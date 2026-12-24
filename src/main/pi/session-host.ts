/** Одна pi-сессия: ленивый старт, хендшейк, трансляция событий, диалоги расширений,
 *  abort/модель/thinking/переименование, рестарт после падения с `--session <путь>` и реплеем истории.
 *  Порт жизненного цикла `PiSession`. Реестр хостов — `PiHost`. */
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { DialogAnswer, ExtensionDialog, HandoffSignal, UiEvent } from '../../shared/agent-events'
import type { ContextBreakdownResult, DialogResult, PiStatus, PromptBehavior, PromptResult, ProjectEntry, QueueTexts, RewindResult, Settings } from '../../shared/ipc-contracts'
import type { CodeCheckpoints } from '../git/code-checkpoints'
import type { PiJsonObject, PiSlashCommand } from '../../shared/protocol-types'
import type { PiHandshakeResult, PiResponse } from '../../shared/protocol-types'
import type { PiModelInfo } from '../../shared/protocol-types'
import type { PiBackend } from './backends/types'
import { PiConnection } from './connection'
import { createPiBackend } from './backends/factory'
import type { CreateBackendResult } from './backends/factory'
import { PiEventTranslator } from './event-translator'
import { stripWslUncPrefix } from './backends/shell'
import { decodeExtensionDialog, decodeExtensionUi, encodeDialogAnswer } from './extension-ui'
import { decodeAskQaPairs } from '../../shared/ask-questions'
import { ensureAskExtension } from './ask-extension'
import { ensureSessionToolsExtension } from './session-tools-extension'
import { ensureTelegramNotifyExtension } from './telegram-notify-extension'
import { ensureHandoffExtension } from './handoff-extension'
import { advancedFlag } from '../../shared/advanced'
import { ensureLoopStopExtension } from './loop-stop-extension'
import { ensureModelsRefreshExtension, MODELS_REFRESH_COMMAND } from './models-refresh-extension'
import { ensureKanbanExtension } from './kanban-extension'
import { ensureBrowserExtension } from './browser-extension'
import { ensureGitlabExtension, gitlabMergeEnv } from './gitlab-extension'
import { decodeTelegramAgentTitle } from '../../../resources/telegram-notify/catalog'
import { decodeGitlabAgentTitle, gitlabAgentCall } from '../gitlab/gitlab-agent'
import { GitLabService } from '../gitlab/gitlab-service'
import { ensureSubagentBridgeExtension } from './subagent-bridge-extension'
import { readAttachmentImages } from '../attachments/attachments'
import { runHandshake, decodeSessionTokens, decodeCommands, decodeModel, dataObject } from './handshake'
import { usagePromptFor } from './usage-probes'
import { listProviderExtensions } from './provider-extensions'
import { fallbackTitle, generateSessionTitle } from './session-title'
import { sessionStatus } from './session-status'
import { piArgs, splitArgs } from './pi-args'
import { estimateContextBreakdown } from './context-breakdown'
import { getDaemonClient } from '../daemon/client'
import { errorMessage, sanitizeErrorText } from '../../shared/errors'
import { clampIdleProcessMinutes } from '../settings/settings'

export interface SessionHostListener {
  onStatus(status: PiStatus): void
  onEvent(event: UiEvent): void
  onHandoffRequest(signal: HandoffSignal): void
  /** Агент попросил открыть панель браузера (browser_open_panel); гейт настройки — здесь. */
  onBrowserOpenPanel(): void
}

interface PendingDialogEntry {
  dialog: ExtensionDialog
  timer: NodeJS.Timeout | null
}

const DIALOG_EXPIRY_GRACE_MS = 2000
/** Инструменты, спавнящие фоновых субагентов/воркфлоу — только после них ждём грейс-паузу на subagents:started. */
const SUBAGENT_SPAWNING_TOOLS = new Set(['Agent', 'SubagentWorkflow'])
/** subagents:started уходит асинхронно и часто приходит после turn_end — столько ждём его. */
const SUBAGENT_GRACE_MS = 2000
/** Сколько ждём ответ pi на abort, прежде чем считать процесс зависшим и гасить соединение. */
const ABORT_TIMEOUT_MS = 5000

function modelKey(model: { provider: string; id: string } | null | undefined): string | null {
  return model ? `${model.provider}/${model.id}` : null
}

/** Очередь с возвращённым в неё снятым элементом (когда перевставить некуда — нет хода). */
function withRemoved(remaining: QueueTexts, kind: keyof QueueTexts, removed: string | null): QueueTexts {
  if (removed === null) return remaining
  return kind === 'steering'
    ? { steering: [...remaining.steering, removed], followUp: remaining.followUp }
    : { steering: remaining.steering, followUp: [...remaining.followUp, removed] }
}

/** Текст user-сообщения из записи pi (message.content — строка или блоки). */
function userPromptText(entry: PiJsonObject): string | null {
  if (entry['type'] !== 'message') return null
  const message = entry['message']
  if (typeof message !== 'object' || message === null) return null
  const m = message as PiJsonObject
  if (m['role'] !== 'user') return null
  const content = m['content']
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      if (typeof block === 'object' && block !== null && (block as PiJsonObject)['type'] === 'text') {
        const text = (block as PiJsonObject)['text']
        if (typeof text === 'string') parts.push(text)
      }
    }
    return parts.join('')
  }
  return null
}

/** Индекс промпта в списке get_fork_messages: матч по тексту с конца (как matchPromptIds в jb-pi). */
function matchPromptFromTail(messages: { entryId: string; text: string }[], text: string, occurrence: number): number {
  let seen = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].text.trim() === text.trim()) {
      if (seen === occurrence) return i
      seen++
    }
  }
  return -1
}

/** Вшитые PiWright расширения, ставятся перед спавном pi; порядок = порядок `-e`. */
function ensurePiwrightExtensions(project: ProjectEntry, settings: Settings): Promise<(string | null)[]> {
  const extensions = [
    ensureAskExtension(project, settings),
    ensureSessionToolsExtension(project, settings),
    ensureTelegramNotifyExtension(project, settings),
    ensureModelsRefreshExtension(project, settings),
    ensureSubagentBridgeExtension(project, settings),
    ...(advancedFlag(settings, project, 'handoffEnabled') ? [ensureHandoffExtension(project, settings)] : []),
    ...(advancedFlag(settings, project, 'loopsEnabled') ? [ensureLoopStopExtension(project, settings)] : []),
    ...(advancedFlag(settings, project, 'kanbanEnabled') ? [ensureKanbanExtension(project, settings)] : []),
    ...(advancedFlag(settings, project, 'browserEnabled') ? [ensureBrowserExtension(project, settings)] : []),
    ...(advancedFlag(settings, project, 'gitlabEnabled') ? [ensureGitlabExtension(project, settings)] : [])
  ]
  return Promise.all(extensions)
}

export interface SessionHostOptions {
  /** Файл сессии для возобновления — спавн с `--session <путь>` и реплей истории. */
  sessionFile?: string | null
  createBackend?: (project: ProjectEntry, settings: Settings) => Promise<CreateBackendResult>
  /** Установка вшитых расширений; null в списке — стартовать без этого расширения. */
  installExtensions?: (project: ProjectEntry, settings: Settings) => Promise<(string | null)[]>
  /** Расширения с `registerProvider` для `pi -e` генератора названия. Пустой список — без них. */
  listProviderExtensions?: (project: ProjectEntry, settings: Settings) => Promise<string[]>
  /** Каталог моделей/уровней thinking из кэша прошлых сессий — виден в UI до хендшейка. */
  seedModels?: PiModelInfo[]
  seedThinkingLevels?: string[]
  /** Последний выбор пользователя (настройки) — применяется в новой сессии сразу после хендшейка. */
  initialModel?: string | null
  initialThinkingLevel?: string | null
  /** Имя сессии до подъёма процесса — уйдет в хендшейке (fork: «(fork) <родитель>»). */
  initialSessionName?: string | null
  /** Cached display title for the first status (restore/history) — never sent to pi. */
  seedTitle?: string | null
  /** Форк при старте на файле родительской сессии: userText=null → clone всей сессии,
   *  иначе fork на user-промпт (точка после ответа агента) до хендшейка — порт handshake-fork из jb-pi. */
  forkSpec?: { userText: string | null; occurrence: number }
  /** Handoff: файл сессии-родителя — до хендшейка уходит `new_session {parentSession}`
   *  (pi пишет lineage в заголовок нового файла). Только для новых сессий (без sessionFile). */
  parentSessionFile?: string | null
  /** Грейс-пауза на subagents:started после turn_end (переопределяется в тестах). */
  subagentGraceMs?: number
  /** Test override of the idle-process stop delay, ms. Omit to use settings.idleProcessMinutes. */
  idleGraceMs?: number
  /** Чекпоинты кода для отката (rewind); null — откат кода недоступен (только сессия). */
  checkpoints?: CodeCheckpoints | null
  /** Файл сессии стал известен/изменился (хендшейк новой сессии, fork) — реестр вкладок восстановления.
   *  sessionKey — ключ ребёнка в демоне (null — локальный спавн); по нему чистятся отвязанные вкладки. */
  onSessionFile?: (sessionFile: string, sessionKey: string | null) => void
  /** Пользователь выбрал уровень thinking для модели (ключ provider/id) — персист в настройки (thinkingLevelByModel). */
  onThinkingLevelChosen?: (modelKey: string, level: string) => void
  /** Ответ на ask-диалог записан в канбан-карточки, привязанные к сессии (card.qa). Fire-and-forget. */
  recordQa?: (project: ProjectEntry, sessionId: string, qa: { question: string; answer: string }[]) => void
  /** Инструменты встроенного браузера: env-переменные CDP (PIWRIGHT_BROWSER_CDP и др.) для спавна
   *  + синхронизация managed MCP-записи; null — браузер выключен/закрыт. */
  browserTools?: (project: ProjectEntry) => Promise<Record<string, string> | null>
  /** Queue a telegram agent message (notify_telegram tool); null = sent, string = error. */
  queueAgentTelegram?: (projectLabel: string, title: string, text: string) => string | null
}

export class SessionHost {
  readonly id = randomUUID()

  private conn: PiConnection | null = null
  /** Ожидается agent_start от нашего prompt (не nudge/follow_up из pi) — сбрасывается первым agent_start. */
  private ownPromptPending = false
  private backend: PiBackend | null = null
  private sessionFile: string | null
  private startPromise: Promise<void> | null = null
  private translator: PiEventTranslator | null = null
  /** Не null во время реплея: emit копит события в массив, а не шлёт по одному. */
  private replayBuffer: UiEvent[] | null = null
  private handshake: PiHandshakeResult | null = null
  private lastState: PiStatus['state'] = 'idle'
  private lastStatusData: PiStatus | null = null
  private sessionName: string | null = null
  private firstUserText: string | null = null
  private seedTitle: string | null = null
  /** Уровень thinking/имя сессии/модель, выбранные до подъёма процесса, — уйдут в хендшейке и сразу после него. */
  private desiredThinkingLevel: string | null = null
  private desiredSessionName: string | null = null
  private desiredModel: string | null = null
  /** Provider already probed for a usage command in this pi process. Cleared in start(). */
  private usageProbedProvider: string | null = null
  /** Форк/клон родительской сессии при старте (см. SessionHostOptions.forkSpec). */
  private readonly forkSpec: { userText: string | null; occurrence: number } | undefined
  /** Handoff: файл сессии-родителя для lineage (см. SessionHostOptions.parentSessionFile). */
  private readonly parentSessionFile: string | null
  /** Название первой сессии уже генерировали (успешно или нет) — второй раз не спавним одноразовый pi. */
  private titleGenerated = false
  /** Тоггл Telegram-уведомлений этой сессии — независим от remote-шаринга (jb-pi: поле вкладки);
   *  мост держит зеркало для телефона, источник истины — здесь. */
  telegramEnabled = false
  private readonly seedModels: PiModelInfo[]
  private readonly seedThinkingLevels: string[]
  private readonly subagentGraceMs: number
  private readonly idleGraceOverrideMs: number | undefined
  private readonly pendingDialogs = new Map<string, PendingDialogEntry>()
  /** Активные субагенты/воркфлоу (subagents_activity) — ход с ними не переходит в ready. */
  private readonly subagents = new Set<string>()
  private readonly workflows = new Set<string>()
  private waitingSubagents = false
  /** turn_end этого хода уже разрешён или отложен — дубль agent_end/agent_settled гасим. */
  private turnEndHandled = false
  private turnEndTimer: NodeJS.Timeout | null = null
  /** Остановка процесса pi после idle-хода. Вкладку не закрывает. */
  private idleKillTimer: NodeJS.Timeout | null = null
  /** prompt/edit/rewind ещё не дошёл до agent_start — процесс не гасить. */
  private idleKillHeld = false
  /** Запрос GitLab-tool ещё выполняется — процесс не гасить. */
  private gitlabInflight = 0
  private queuedSteering = 0
  private queuedFollowUp = 0
  /** Таймер ожидания nudge от pi-subagents после завершения последнего субагента. */
  private resolveTimer: NodeJS.Timeout | null = null
  /** В ходе был вызов Agent/SubagentWorkflow — спавн уходит асинхронно, нужен грейс-окно. */
  private subagentToolSeen = false
  /** Check-ход петли: его turn_end помечается check — без звука и Telegram-уведомления. */
  private checkTurnPending = false
  /** Ошибка текущего хода: из translator на agent_end (message_end с ошибкой приходит раньше)
   *  или из onError на agent_settled (ход с субагентами). Гасит дубль turn_error. */
  private turnError: string | null = null
  private readonly remoteTaps = new Set<(line: string) => void>()
  private readonly createBackend: (project: ProjectEntry, settings: Settings) => Promise<CreateBackendResult>
  private readonly installExtensions: (project: ProjectEntry, settings: Settings) => Promise<(string | null)[]>
  private readonly listProviderExtensions: (project: ProjectEntry, settings: Settings) => Promise<string[]>
  /** Чекпоинты кода (rewind): слот user-промпта активной ветки → снапшот перед его отправкой. */
  private readonly checkpoints: CodeCheckpoints | null
  /** Файл сессии стал известен/изменился (хендшейк новой сессии, fork) — реестр вкладок восстановления.
   *  sessionKey — ключ ребёнка в демоне (null — локальный спавн); по нему чистятся отвязанные вкладки. */
  private readonly onSessionFile: ((sessionFile: string, sessionKey: string | null) => void) | null
  /** Персист выбранного уровня thinking по модели (thinkingLevelByModel в настройках). */
  private readonly onThinkingLevelChosen: ((modelKey: string, level: string) => void) | null
  /** Ответ на ask-диалог — в канбан-карточки сессии (card.qa); null — запись выключена. */
  private readonly recordQa: ((project: ProjectEntry, sessionId: string, qa: { question: string; answer: string }[]) => void) | null
  /** Env браузера для спавна (CDP-прокси); null — выключено. */
  private readonly browserTools: ((project: ProjectEntry) => Promise<Record<string, string> | null>) | null
  /** Queue a telegram agent message; null = disabled. */
  private readonly queueAgentTelegram: ((projectLabel: string, title: string, text: string) => string | null) | null
  private checkpointsMap = new Map<number, { sha: string; ts: number }>()
  private checkpointsLoaded: Promise<void> | null = null
  /** Слот следующего промпта (= число user-промптов активной ветки); null — не синхронизировано. */
  private nextPromptSlot: number | null = null

  constructor(
    private readonly getSettings: () => Settings,
    private readonly listener: SessionHostListener,
    public readonly project: ProjectEntry,
    opts: SessionHostOptions = {}
  ) {
    this.sessionFile = opts.sessionFile ?? null
    this.createBackend = opts.createBackend ?? createPiBackend
    this.installExtensions = opts.installExtensions ?? ensurePiwrightExtensions
    this.listProviderExtensions = opts.listProviderExtensions ?? listProviderExtensions
    this.seedModels = opts.seedModels ?? []
    this.seedThinkingLevels = opts.seedThinkingLevels ?? []
    this.subagentGraceMs = opts.subagentGraceMs ?? SUBAGENT_GRACE_MS
    this.idleGraceOverrideMs = opts.idleGraceMs
    this.desiredModel = opts.initialModel ?? null
    this.desiredThinkingLevel = opts.initialThinkingLevel ?? null
    this.desiredSessionName = opts.initialSessionName ?? null
    this.forkSpec = opts.forkSpec
    this.parentSessionFile = opts.parentSessionFile ?? null
    this.checkpoints = opts.checkpoints ?? null
    this.onSessionFile = opts.onSessionFile ?? null
    this.onThinkingLevelChosen = opts.onThinkingLevelChosen ?? null
    this.recordQa = opts.recordQa ?? null
    this.browserTools = opts.browserTools ?? null
    this.queueAgentTelegram = opts.queueAgentTelegram ?? null
    const seed = opts.seedTitle?.trim()
    this.seedTitle = seed === undefined || seed.length === 0 || seed === 'New Chat' ? null : seed.slice(0, 300)
    this.status('idle')
  }

  /** Заголовок: имя сессии → первый текст пользователя → кэш → «New Chat». */
  private get title(): string {
    return this.sessionName ?? this.firstUserText ?? this.seedTitle ?? 'New Chat'
  }

  private status(state: PiStatus['state'], error: string | null = null): void {
    this.lastState = state
    const snapshot: PiStatus = {
      hostId: this.id,
      state,
      backend: this.backend?.displayName ?? null,
      model: this.handshake?.model
        ? `${this.handshake.model.provider}/${this.handshake.model.id}`
        : this.desiredModel,
      sessionId: this.handshake?.sessionId ?? null,
      sessionFile: this.sessionFile,
      error: error !== null ? sanitizeErrorText(error) : null,
      models: this.handshake?.models ?? this.seedModels,
      thinkingLevels: this.handshake?.thinkingLevels ?? this.seedThinkingLevels,
      thinkingLevel: this.handshake?.thinkingLevel ?? this.desiredThinkingLevel,
      project: this.project,
      title: this.title,
      dot:
        state === 'error' && this.pendingDialogs.size === 0
          ? 'error'
          : sessionStatus(state === 'streaming', [...this.pendingDialogs.values()].map((e) => e.dialog.kind), state === 'waiting')
    }
    this.lastStatusData = snapshot
    this.listener.onStatus(snapshot)
  }

  /** Последний статус — стартовая выдача панели для уже запущенных сессий. */
  lastStatus(): PiStatus | null {
    return this.lastStatusData
  }

  /** Идёт ход (agent_start…agent_settled) — для remote-моста при регистрации. */
  get streaming(): boolean {
    return this.lastState === 'streaming'
  }

  /** Ход в полёте: стриминг или отложенный turn_end (субагенты) — процесс демона стоит держать
   *  при закрытии вкладки/приложения, даже если статус уже не «streaming». */
  get inFlight(): boolean {
    return this.lastState === 'streaming' || this.lastState === 'waiting'
  }

  /** Файл сессии текущей ветки — для форка в новую сессию (PiHost.createFork). */
  get sessionFilePath(): string | null {
    return this.sessionFile
  }

  /** Заголовок для remote-моста (имя → первый текст → «New Chat»). */
  get displayTitle(): string {
    return this.title
  }

  /** Remote-мост: сырые строки stdout pi; переживают рестарт процесса — как в jb-pi. */
  addRemoteTap(tap: (line: string) => void): void {
    this.remoteTaps.add(tap)
    this.conn?.addRawSink(tap)
  }

  removeRemoteTap(tap: (line: string) => void): void {
    this.remoteTaps.delete(tap)
    this.conn?.removeRawSink(tap)
  }

  /** Сырая строка в stdin pi (кадр телефона с переписанным id). */
  sendRemoteLine(line: string): void {
    this.conn?.sendRaw(line)
  }

  /** RPC-запрос от моста; reject — процесс не жив. */
  requestRemote(type: string, fields?: PiJsonObject | null): Promise<PiResponse> {
    return this.conn !== null ? this.conn.request(type, fields) : Promise.reject(new Error('pi connection is not running'))
  }

  /** Ответ с телефона (remote-мост): снять диалог с ПК, сообщить renderer'у, пересчитать точку. */
  respondRemoteUi(id: string, fields: PiJsonObject): void {
    const entry = this.pendingDialogs.get(id)
    if (entry !== undefined) {
      if (entry.timer !== null) clearTimeout(entry.timer)
      this.pendingDialogs.delete(id)
      this.emit({ type: 'dialog_answered', id, by: 'phone' })
      this.status(this.lastState)
      this.armIdleKill()
    }
    this.conn?.respondExtensionUi(id, fields)
  }

  private emit(event: UiEvent): void {
    if (this.replayBuffer !== null) {
      this.replayBuffer.push(event)
      return
    }
    this.listener.onEvent(event)
  }

  /** Ленивый старт: бэкенд из настроек → спавн → хендшейк → реплей истории при возобновлении.
   *  Упавший процесс поднимается заново с `--session <файл>` на следующем prompt. */
  ensureStarted(): Promise<void> {
    if (this.conn !== null && this.conn.running) return Promise.resolve()
    if (this.startPromise !== null) return this.startPromise
    this.startPromise = this.start()
      .catch((err: unknown) => {
        const message = errorMessage(err)
        this.conn = null
        this.status('error', message)
        throw err
      })
      .finally(() => {
        this.startPromise = null
      })
    return this.startPromise
  }

  private async start(): Promise<void> {
    this.usageProbedProvider = null
    const settings = this.getSettings()
    const projectDir = this.project.dir.trim()
    if (projectDir.length === 0) {
      throw new Error('Project directory is not set.')
    }
    const resume = this.sessionFile !== null
    this.status('starting')
    const created = await this.createBackend(this.project, settings)
    if (created.backend === null) {
      throw new Error(created.error)
    }
    this.backend = created.backend
    const translator = new PiEventTranslator({
      onAssistantTextDelta: (text) => this.emit({ type: 'assistant_delta', text }),
      onThoughtDelta: (text) => this.emit({ type: 'thought_delta', text }),
      onStreamSpeed: (kind, tps) => this.emit({ type: 'stream_speed', kind, tps }),
      onInjectedUserMessage: (text) => {
        if (this.firstUserText === null && text.trim().length > 0) this.firstUserText = text.trim()
        this.emit({ type: 'injected_user_message', text })
      },
      onUserMessage: (text) => {
        if (this.firstUserText === null && text.trim().length > 0) this.firstUserText = text.trim()
        this.emit({ type: 'user_message', text })
      },
      onQueueUpdate: (steering, followUp) => {
        this.queuedSteering = steering.length
        this.queuedFollowUp = followUp.length
        if (this.queuedSteering > 0 || this.queuedFollowUp > 0) this.cancelIdleKill()
        else this.armIdleKill()
        this.emit({ type: 'queue_update', steering, followUp })
      },
      onToolStart: (call) => {
        if (call.parentToolCallId === null && SUBAGENT_SPAWNING_TOOLS.has(call.name)) this.subagentToolSeen = true
        this.emit({ type: 'tool_start', call })
      },
      onToolUpdate: (id, text) => this.emit({ type: 'tool_update', id, text }),
      onToolEnd: (call, result) => this.emit({ type: 'tool_end', call, result }),
      onContextUsageUpdate: (usage) => this.emit({ type: 'context_usage', used: usage.used, size: usage.size }),
      onSessionNameChanged: (name) => {
        if (name !== null && name.trim().length > 0) this.sessionName = name
        this.emit({ type: 'session_name', name })
        this.status(this.lastState)
      },
      onNotify: (message, isError) => this.emit({ type: 'notify', message, isError }),
      onCompactionStart: (reason) => this.emit({ type: 'compaction_start', reason }),
      onCompactionEnd: (end) => this.emit({ type: 'compaction_end', end }),
      onRetryStart: (retry) => this.emit({ type: 'retry_start', retry }),
      onRetryEnd: (end) => this.emit({ type: 'retry_end', end }),
      onResult: (usage) => this.emit({ type: 'turn_result', usage }),
      onError: (message) => {
        // Ход с субагентами: agent_settled приходит до отложенного turn_end — ошибку фиксируем
        // сразу (звук + запись в чате + красный статус), дубль на agent_end гасим.
        if (this.turnError !== null) return
        this.turnError = message
        this.emit({ type: 'turn_error', message })
        this.status('error', message)
      },
      onSubagentsActivity: (kind, id) => {
        this.trackSubagents(kind, id)
        this.emit({ type: 'subagents_activity', kind, id })
      },
      onHandoffRequest: (signal) => {
        if (!advancedFlag(this.getSettings(), this.project, 'handoffEnabled')) {
          this.emit({ type: 'notify', message: 'Handoff is disabled in settings', isError: true })
          return
        }
        this.listener.onHandoffRequest(signal)
      },
      onBrowserOpenPanel: () => {
        if (advancedFlag(this.getSettings(), this.project, 'browserAgentPanel')) this.emit({ type: 'browser_open_panel' })
      }
    })
    const conn = new PiConnection(created.backend.spawner, {
      onEvent: (type, payload) => this.handleEvent(translator, type, payload),
      onExtensionUiRequest: (id, method, payload) => this.handleDialogRequest(id, method, payload),
      onDisconnected: (cause, exitCode, stderrTail) => {
        this.conn = null
        this.translator = null
        this.handshake = null
        this.clearPendingDialogs()
        this.cancelTurnEndTimer()
        this.cancelResolveTimer()
        this.cancelIdleKill()
        this.turnEndHandled = false
        this.waitingSubagents = false
        this.checkTurnPending = false
        const message = cause !== null || exitCode !== null
          ? `pi exited (code ${exitCode ?? '?'}). stderr: ${stderrTail || '—'}`
          : 'pi exited'
        this.status('disconnected', message)
      }
    })
    try {
      const installed = await this.installExtensions(this.project, settings)
      // Env браузера (CDP) + managed MCP-запись — до спавна: pi читает mcp.json на старте.
      const browserEnv = this.browserTools !== null ? await this.browserTools(this.project) : null
      const mergeEnv = gitlabMergeEnv(settings, this.project)
      const spawnEnv = browserEnv === null && mergeEnv === null ? null : { ...(browserEnv ?? {}), ...(mergeEnv ?? {}) }
      // WSL: pi внутри дистрибутива UNC-путь не видит — для `-e` нужен POSIX-путь.
      const extensionPaths = installed.map((path) =>
        path !== null && this.project.kind === 'wsl' ? (stripWslUncPrefix(path) ?? path) : path
      )
      await conn.start({ cwd: projectDir, args: piArgs(this.sessionFile, extensionPaths, splitArgs(settings.piExtraArgs)), env: spawnEnv })
      // Форк/клон до хендшейка — иначе pi писал бы в файл родительской сессии (как в jb-pi).
      if (this.forkSpec !== undefined) await this.branchAtStart(conn)
      // Handoff: линидж родителя — new_session до хендшейка, чтобы хендшейк увидел уже финальный файл.
      if (!resume && this.parentSessionFile !== null) {
        const switched = await conn.request('new_session', { parentSession: this.parentSessionFile })
        if (!switched.success) throw new Error(`handoff: new_session failed: ${switched.error ?? 'no details'}`)
      }
      const handshake = await runHandshake(conn, {
        desiredThinkingLevel: this.desiredThinkingLevel,
        sessionName: this.desiredSessionName
      })
      const handshakeSessionName = this.desiredSessionName
      this.desiredSessionName = null
      // Имя из файла сессии (`get_state.sessionName`) — иначе restore даёт title=первый промпт.
      if (this.sessionName === null) this.sessionName = handshakeSessionName ?? handshake.sessionName
      this.sessionFile = handshake.sessionFile
      this.handshake = handshake
      translator.contextWindow = handshake.model?.contextWindow ?? 0
      this.conn = conn
      this.translator = translator
      this.syncDaemonKey(conn)
      for (const tap of this.remoteTaps) conn.addRawSink(tap)
      if (handshake.sessionTokens !== null) {
        this.emit({ type: 'session_stats', tokens: handshake.sessionTokens })
      }
      if (resume) {
        const response = await conn.request('get_messages')
        const data: PiJsonObject =
          response.data !== null && typeof response.data === 'object' && !Array.isArray(response.data)
            ? (response.data as PiJsonObject)
            : {}
        const messages = data['messages']
        if (Array.isArray(messages)) {
          // Реплей длинной истории — сотни мелких IPC; копим в буфер и отдаём одним пакетом.
          const batch: UiEvent[] = []
          this.replayBuffer = batch
          try {
            translator.replay(messages)
          } finally {
            this.replayBuffer = null
          }
          if (batch.length > 0) this.emit({ type: 'replay_batch', events: batch })
        }
      }
      if (this.desiredModel !== null && this.desiredModel !== modelKey(handshake.model)) {
        // Модели нет в каталоге этого бэкенда (выбор из другого) — оставляем дефолт pi.
        if (handshake.models.some((m) => `${m.provider}/${m.id}` === this.desiredModel)) {
          await this.applyModelKey(this.desiredModel, this.desiredThinkingLevel)
        }
      }
      // Handshake gated the level against the default model's levels; after a model
      // switch pi clamps the level (e.g. max -> high), so re-apply the desired one.
      const desired = this.desiredThinkingLevel
      const hs = this.handshake
      if (
        hs !== null &&
        desired !== null &&
        desired.length > 0 &&
        desired !== hs.thinkingLevel &&
        hs.thinkingLevels.includes(desired)
      ) {
        const response = await conn.request('set_thinking_level', { level: desired })
        if (response.success) {
          this.handshake = { ...hs, thinkingLevel: desired }
          await this.refreshThinkingState()
        }
      }
      await this.syncPromptSlot(conn)
      await this.probeUsage(conn)
      // Аттач к ребёнку демона посреди хода: ход продолжается — статус streaming (turnEndHandled
      // гасит гонку «ход кончился во время хендшейка/реплея» — тогда останется ready).
      // Renderer не видел agent_start хода (начался до аттача) — синтетический turn_start
      // включает streaming-UI («Подсказать», followUp-отправка); external=true — LoopController
      // при pendingAttach возобновляет рабочий ход, а не глотает его как чужой.
      if (resume && conn.attachedStreaming && !this.turnEndHandled) {
        this.emit({ type: 'turn_start', external: true })
        this.status('streaming')
      } else if (this.lastState === 'starting') this.status('ready')
      // Диалоги без ответа, хранившиеся в демоне, пока приложение было закрыто: реплеим карточки
      // (dialog_open после replay_batch — карточка в конце транскрипта), статус пересчитается
      // в question (жёлтый кружок); таймер хода рендерер гасит по открытой карточке.
      for (const frame of conn.attachedDialogs) {
        const dialogId = typeof frame['id'] === 'string' ? frame['id'] : null
        const method = typeof frame['method'] === 'string' ? frame['method'] : null
        if (dialogId !== null && method !== null) this.handleDialogRequest(dialogId, method, frame)
      }
    } catch (err) {
      conn.close()
      throw err instanceof Error ? err : new Error(String(err))
    }
  }

  private handleEvent(translator: PiEventTranslator, type: string, payload: Record<string, unknown>): void {
    if (type === 'agent_start') {
      const external = !this.ownPromptPending
      this.ownPromptPending = false
      this.idleKillHeld = false
      this.cancelTurnEndTimer()
      this.cancelResolveTimer()
      this.cancelIdleKill()
      this.turnEndHandled = false
      this.waitingSubagents = false
      this.subagentToolSeen = false
      this.turnError = null
      this.emit({ type: 'turn_start', external })
      this.status('streaming')
    } else if (type === 'agent_settled' || type === 'agent_end') {
      translator.onEvent(type, payload)
      this.handleTurnEnd()
      return
    } else if (type === 'message_start' && (payload['message'] as Record<string, unknown> | undefined)?.['role'] === 'assistant') {
      this.emit({ type: 'assistant_message_start' })
    }
    translator.onEvent(type, payload)
  }

  /** Субагенты/воркфлоу: учёт активных; когда ожидающий их ход дождался — разрешаем turn_end. */
  private trackSubagents(
    kind: 'started' | 'completed' | 'workflow_started' | 'workflow_settled' | 'disposed',
    id: string | null
  ): void {
    if (kind === 'disposed') {
      this.subagents.clear()
      this.workflows.clear()
    } else if (kind === 'started' && id !== null) {
      this.subagents.add(id)
    } else if (kind === 'completed' && id !== null) {
      this.subagents.delete(id)
    } else if (kind === 'workflow_started' && id !== null) {
      this.workflows.add(id)
    } else if (kind === 'workflow_settled' && id !== null) {
      this.workflows.delete(id)
    }
    if (this.waitingSubagents && this.subagents.size === 0 && this.workflows.size === 0) {
      this.scheduleDeferredResolve()
    }
    if (this.subagents.size > 0 || this.workflows.size > 0) this.cancelIdleKill()
    else this.armIdleKill()
  }

  /** Последний субагент завершился: pi-subagents сразу шлёт nudge (внешний ход-резюме
   *  «Субагент готов: …») — даём ему прийти в грейс-окне, чтобы единственный turn_end
   *  со звуком и телеграмом прислал именно этот ход, а не момент завершения субагента. */
  private scheduleDeferredResolve(): void {
    this.cancelResolveTimer()
    this.resolveTimer = setTimeout(() => {
      this.resolveTimer = null
      if (!this.turnEndHandled) return
      if (this.subagents.size > 0 || this.workflows.size > 0) {
        this.waitingSubagents = true
        return
      }
      this.finishTurnEnd()
    }, this.subagentGraceMs)
    this.resolveTimer.unref()
  }

  private cancelResolveTimer(): void {
    if (this.resolveTimer !== null) {
      clearTimeout(this.resolveTimer)
      this.resolveTimer = null
    }
  }

  /** Конец хода: при живых субагентах — статус waiting, turn_end откладывается до их завершения;
   *  после Agent/SubagentWorkflow — грейс-пауза (subagents:started приходит после turn_end).
   *  Звук окончания хода и Telegram-уведомление привязаны к turn_end — при waiting они уходят
   *  только когда субагенты завершатся и сессия реально перейдёт в ready. */
  private handleTurnEnd(): void {
    if (this.turnEndHandled) return
    this.turnEndHandled = true
    if (this.subagents.size > 0 || this.workflows.size > 0) {
      this.waitingSubagents = true
      this.status('waiting')
      return
    }
    if (this.subagentToolSeen) {
      this.status('waiting')
      this.turnEndTimer = setTimeout(() => {
        this.turnEndTimer = null
        if (this.subagents.size === 0 && this.workflows.size === 0) this.resolveDeferredTurnEnd()
        else this.waitingSubagents = true
      }, this.subagentGraceMs)
      this.turnEndTimer.unref()
      return
    }
    this.finishTurnEnd()
  }

  /** Отложенный turn_end разрешается: субагенты завершились или грейс-окно истекло пустым.
   *  turnEndHandled остаётся true до следующего agent_start — иначе запоздалый agent_settled
   *  после разрешения даст второй turn_end (дубль звука и Telegram-уведомления). */
  private resolveDeferredTurnEnd(): void {
    if (!this.turnEndHandled) return
    this.finishTurnEnd()
  }

  private finishTurnEnd(): void {
    this.waitingSubagents = false
    const check = this.checkTurnPending
    this.checkTurnPending = false
    // Ошибка модели известна уже к agent_end — turn_error вместо completion-звука,
    // статус error (красный кружок) вместо ready.
    const translatorError = this.translator?.turnError ?? null
    if (translatorError !== null && this.turnError === null) {
      this.turnError = translatorError
      this.emit({ type: 'turn_error', message: translatorError })
    }
    const error = this.turnError
    const end: UiEvent = { type: 'turn_end' }
    if (check) end.check = true
    if (error !== null) end.error = error
    this.emit(end)
    this.status(error !== null ? 'error' : 'ready', error)
    this.refreshSessionStats()
    this.armIdleKill()
  }

  /** Петля помечает свой check-промпт: ход завершится turn_end без звука и уведомления. */
  markCheckTurn(): void {
    this.checkTurnPending = true
  }

  private cancelTurnEndTimer(): void {
    if (this.turnEndTimer !== null) {
      clearTimeout(this.turnEndTimer)
      this.turnEndTimer = null
    }
  }

  private cancelIdleKill(): void {
    if (this.idleKillTimer !== null) {
      clearTimeout(this.idleKillTimer)
      this.idleKillTimer = null
    }
  }

  /** prompt/edit/rewind ещё не дошёл до agent_start. */
  private holdIdleKill(): void {
    this.idleKillHeld = true
    this.cancelIdleKill()
  }

  private releaseIdleKill(): void {
    this.idleKillHeld = false
    this.armIdleKill()
  }

  private idleKillDelayMs(): number {
    if (this.idleGraceOverrideMs !== undefined) return Math.max(0, this.idleGraceOverrideMs)
    const minutes = this.getSettings().idleProcessMinutes
    const clamped = typeof minutes === 'number' && Number.isFinite(minutes) ? clampIdleProcessMinutes(minutes) : 10
    return clamped * 60_000
  }

  private canIdleKill(): boolean {
    if (this.idleKillHeld || this.ownPromptPending || this.gitlabInflight > 0) return false
    if (this.conn === null || !this.conn.running) return false
    if (this.lastState !== 'ready') return false
    if (this.pendingDialogs.size > 0) return false
    if (this.waitingSubagents || this.subagents.size > 0 || this.workflows.size > 0) return false
    if (this.queuedSteering > 0 || this.queuedFollowUp > 0) return false
    if (this.remoteTaps.size > 0) return false
    return true
  }

  private armIdleKill(): void {
    this.cancelIdleKill()
    if (!this.canIdleKill()) return
    this.idleKillTimer = setTimeout(() => {
      this.idleKillTimer = null
      this.killIdleProcess()
    }, this.idleKillDelayMs())
    this.idleKillTimer.unref()
  }

  /** Stop the pi process only. Host, tab and transcript stay; the next prompt restarts pi. */
  private killIdleProcess(): void {
    if (!this.canIdleKill()) return
    const conn = this.conn
    this.conn = null
    this.translator = null
    conn?.close()
  }

  /** Суммарные токены сессии после хода — fire-and-forget, renderer заменяет totals целиком. */
  private refreshSessionStats(): void {
    const conn = this.conn
    if (conn === null || !conn.running) return
    void conn
      .request('get_session_stats')
      .then((response) => {
        const tokens = decodeSessionTokens(response)
        if (tokens !== null) this.emit({ type: 'session_stats', tokens })
      })
      .catch(() => {})
  }

  /** Ответ tool GitLab без карточки диалога. Префикс уже проверен. */
  private answerGitlabAgent(id: string, title: string): void {
    this.gitlabInflight += 1
    this.cancelIdleKill()
    const finish = (text: string): void => {
      this.gitlabInflight = Math.max(0, this.gitlabInflight - 1)
      this.conn?.respondExtensionUi(id, { value: text })
      this.armIdleKill()
    }
    const body = decodeGitlabAgentTitle(title)
    if (body === undefined || body === null) {
      finish(JSON.stringify({ ok: false, error: 'Invalid request.' }))
      return
    }
    void gitlabAgentCall(new GitLabService(this.getSettings), this.project, body).then(
      (value) => finish(JSON.stringify(value)),
      (err: unknown) => finish(JSON.stringify({ ok: false, error: errorMessage(err) }))
    )
  }

  /** Answer the notify_telegram tool without a dialog: the callback sends, API errors are swallowed. */
  private answerTelegramAgent(id: string, title: string): void {
    const payload = decodeTelegramAgentTitle(title)
    if (payload === undefined || payload === null || typeof payload.text !== 'string') {
      this.conn?.respondExtensionUi(id, { value: 'invalid request' })
      return
    }
    if (payload.text.trim().length === 0) {
      this.conn?.respondExtensionUi(id, { value: 'text is empty' })
      return
    }
    const queue = this.queueAgentTelegram
    if (queue === null) {
      this.conn?.respondExtensionUi(id, { value: 'Telegram is not configured' })
      return
    }
    const project = basename(this.project.dir) || this.project.dir
    this.conn?.respondExtensionUi(id, { value: queue(project, this.title, payload.text) ?? 'queued' })
  }

  /** Диалоги (confirm/select/input/editor) — в реестр и renderer; fire-and-forget методы — статус/виджет/строка ленты.
   *  input с префиксом GitLab — не диалог: ответ пишет GitLabService. */
  private handleDialogRequest(id: string, method: string, payload: Record<string, unknown>): void {
    if (method === 'input' && typeof payload['title'] === 'string' && decodeGitlabAgentTitle(payload['title']) !== undefined) {
      this.answerGitlabAgent(id, payload['title'])
      return
    }
    if (method === 'input' && typeof payload['title'] === 'string' && decodeTelegramAgentTitle(payload['title']) !== undefined) {
      this.answerTelegramAgent(id, payload['title'])
      return
    }
    const dialog = decodeExtensionDialog(method, payload)
    if (dialog === null) {
      const ui = decodeExtensionUi(method, payload)
      if (ui !== null) {
        if (ui.kind === 'status') this.emit({ type: 'extension_status', key: ui.key, text: ui.text })
        else if (ui.kind === 'widget') this.emit({ type: 'widget', key: ui.key, lines: ui.lines })
        else this.emit({ type: 'notify', message: ui.message, isError: ui.isError })
      }
      return
    }
    const entry: PendingDialogEntry = {
      dialog,
      timer:
        dialog.timeoutMs !== null
          ? setTimeout(() => {
              if (this.pendingDialogs.get(id) === entry) {
                this.pendingDialogs.delete(id)
                this.emit({ type: 'dialog_expired', id })
                this.status(this.lastState)
                this.armIdleKill()
              }
            }, dialog.timeoutMs + DIALOG_EXPIRY_GRACE_MS)
          : null
    }
    if (entry.timer !== null) entry.timer.unref()
    this.pendingDialogs.set(id, entry)
    this.cancelIdleKill()
    this.emit({ type: 'dialog_open', id, dialog })
    this.status(this.lastState)
  }

  private clearPendingDialogs(): void {
    for (const entry of this.pendingDialogs.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer)
    }
    this.pendingDialogs.clear()
  }

  /** Ответ на диалог; первый выигрывает, повтор — ошибка. */
  respondDialog(id: string, answer: DialogAnswer): DialogResult {
    const entry = this.pendingDialogs.get(id)
    if (entry === undefined) return { ok: false, error: 'dialog already answered or expired' }
    if (entry.timer !== null) clearTimeout(entry.timer)
    this.pendingDialogs.delete(id)
    this.conn?.respondExtensionUi(id, encodeDialogAnswer(answer))
    if (entry.dialog.kind === 'ask' && answer.kind === 'value') this.recordAskQa(answer.value)
    this.emit({ type: 'dialog_answered', id, by: 'pc' })
    this.status(this.lastState)
    this.armIdleKill()
    return { ok: true, error: null }
  }

  /** Ответ на ask-опрос — в канбан-карточки, привязанные к сессии; без привязки — мимо. */
  private recordAskQa(value: string): void {
    const sessionId = this.handshake?.sessionId
    if (sessionId === undefined || sessionId.length === 0) return
    const qa = decodeAskQaPairs(value)
    if (qa.length === 0) return
    this.recordQa?.(this.project, sessionId, qa)
  }

  getPendingDialogs(): { id: string; dialog: ExtensionDialog }[] {
    return [...this.pendingDialogs.entries()].map(([id, entry]) => ({ id, dialog: entry.dialog }))
  }

  /** Переименовать сессию: живой процесс — `set_session_name`, до подъёма — в хендшейке. */
  async rename(name: string): Promise<PromptResult> {
    const trimmed = name.trim()
    if (trimmed.length === 0) return { ok: false, error: 'Session name is empty' }
    this.sessionName = trimmed
    this.emit({ type: 'session_name', name: trimmed })
    const conn = this.conn
    if (conn === null || !conn.running) {
      this.desiredSessionName = trimmed
      this.status(this.lastState)
      return { ok: true, error: null }
    }
    try {
      const response = await conn.request('set_session_name', { name: trimmed })
      if (!response.success) {
        return { ok: false, error: `set_session_name failed: ${response.error ?? 'no details'}` }
      }
      this.status(this.lastState)
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  /** Прервать ход: сначала снять очередь, затем `abort`. Процесс и сессия живут дальше.
   *  Порт `PiSession.cancel` (тексты снятой очереди не возвращаем в поле ввода).
   *  Запросы с таймаутом: pi, зависший внутри запроса к LLM, не отвечает и IPC-вызов
   *  висит вечно — по таймауту гасим соединение, следующий промпт перезапустит pi. */
  async abort(): Promise<PromptResult> {
    const conn = this.conn
    if (conn === null || !conn.running) return { ok: false, error: 'pi connection is not running' }
    const withTimeout = <T>(p: Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('pi is not responding — connection restarted')), ABORT_TIMEOUT_MS)
        p.then(
          (v) => {
            clearTimeout(timer)
            resolve(v)
          },
          (e: unknown) => {
            clearTimeout(timer)
            reject(e)
          }
        )
      })
    try {
      const cleared = await withTimeout(this.clearQueue(conn))
      await withTimeout(conn.request('abort'))
      return { ok: true, error: null, cleared }
    } catch (err) {
      const message = errorMessage(err)
      if (message.includes('pi is not responding')) {
        conn.close()
        this.conn = null
      }
      return { ok: false, error: message }
    }
  }

  /** Отменить ожидающий авто-ретрай pi (`abort_retry`): pi гасит паузу, ход завершается ошибкой. */
  async abortRetry(): Promise<PromptResult> {
    const conn = this.conn
    if (conn === null || !conn.running) return { ok: false, error: 'pi connection is not running' }
    try {
      await conn.request('abort_retry')
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  /** clear_queue: тексты очереди наружу, renderer гасит очередь событием queue_update. */
  async queueClear(): Promise<PromptResult> {
    const conn = this.conn
    if (conn === null || !conn.running) return { ok: false, error: 'pi connection is not running' }
    try {
      const cleared = await this.clearQueue(conn)
      return { ok: true, error: null, cleared }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  /** Удаление одного элемента: clear_queue → убрать → остальные обратно (steer/follow_up при ходе,
   *  иначе — тексты в cleared, renderer вернёт их в поле ввода). */
  async queueRemove(kind: keyof QueueTexts, index: number): Promise<PromptResult> {
    const conn = this.conn
    if (conn === null || !conn.running) return { ok: false, error: 'pi connection is not running' }
    try {
      const { remaining } = await this.spliceQueue(conn, kind, index)
      if (!this.streaming) return { ok: true, error: null, cleared: remaining }
      const failed = await this.requeueAll(conn, remaining)
      return {
        ok: true,
        error: null,
        cleared: { steering: failed, followUp: [] }
      }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  /** Снять элемент очереди в поле ввода (редактирование): остальные остаются в очереди,
   *  снятый текст возвращается в cleared. Без хода — вся очередь в cleared. */
  async queueTake(kind: keyof QueueTexts, index: number): Promise<PromptResult> {
    const conn = this.conn
    if (conn === null || !conn.running) return { ok: false, error: 'pi connection is not running' }
    try {
      const { removed, remaining } = await this.spliceQueue(conn, kind, index)
      if (!this.streaming || removed === null) return { ok: true, error: null, cleared: withRemoved(remaining, kind, removed) }
      const failed = await this.requeueAll(conn, remaining)
      return {
        ok: true,
        error: null,
        cleared: { steering: [...failed, ...(kind === 'steering' ? [removed] : [])], followUp: kind === 'followUp' ? [removed] : [] }
      }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  /** Перевод элемента в другую очередь (followUp ↔ steering): остальные остаются на месте,
   *  элемент перепостановляется командой целевой очереди. Без хода — вся очередь в cleared. */
  async queueConvert(kind: keyof QueueTexts, index: number, toKind: keyof QueueTexts): Promise<PromptResult> {
    const conn = this.conn
    if (conn === null || !conn.running) return { ok: false, error: 'pi connection is not running' }
    try {
      const { removed, remaining } = await this.spliceQueue(conn, kind, index)
      if (!this.streaming || removed === null) return { ok: true, error: null, cleared: withRemoved(remaining, kind, removed) }
      const failed = await this.requeueAll(conn, remaining)
      if (!(await this.requeue(conn, toKind === 'steering' ? 'steer' : 'follow_up', removed))) failed.push(removed)
      return { ok: true, error: null, cleared: { steering: failed, followUp: [] } }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  /** clear_queue + удаление элемента kind[index]; remaining — очередь без него. */
  private async spliceQueue(conn: PiConnection, kind: keyof QueueTexts, index: number): Promise<{ removed: string | null; remaining: QueueTexts }> {
    const texts = await this.clearQueue(conn)
    const list = [...texts[kind]]
    let removed: string | null = null
    if (index >= 0 && index < list.length) removed = list.splice(index, 1)[0] ?? null
    return {
      removed,
      remaining: { steering: kind === 'steering' ? list : texts.steering, followUp: kind === 'followUp' ? list : texts.followUp }
    }
  }

  private async requeueAll(conn: PiConnection, texts: QueueTexts): Promise<string[]> {
    const failed: string[] = []
    for (const text of texts.steering) {
      if (!(await this.requeue(conn, 'steer', text))) failed.push(text)
    }
    for (const text of texts.followUp) {
      if (!(await this.requeue(conn, 'follow_up', text))) failed.push(text)
    }
    return failed
  }

  private async clearQueue(conn: PiConnection): Promise<QueueTexts> {
    const response = await conn.request('clear_queue')
    if (!response.success) throw new Error(`clear_queue failed: ${response.error ?? 'no details'}`)
    const data = (typeof response.data === 'object' && response.data !== null ? response.data : {}) as Record<string, unknown>
    const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])
    const cleared = { steering: strings(data['steering']), followUp: strings(data['followUp']) }
    this.queuedSteering = 0
    this.queuedFollowUp = 0
    this.emit({ type: 'queue_update', steering: [], followUp: [] })
    this.armIdleKill()
    return cleared
  }

  private async requeue(conn: PiConnection, command: 'steer' | 'follow_up', text: string): Promise<boolean> {
    const response = await conn.request(command, { message: text })
    return response.success
  }

  /** Живой список slash-команд (`get_commands`, включая навыки) для автодополнения;
   *  процесс не поднят или RPC упал — команды последнего хендшейка.
   *  Ленивую сессию (кэш каталога есть, до первого промпта процесс не поднят)
   *  поднимаем здесь: иначе автодополнение в новой сессии пустое. */
  async commands(): Promise<PiSlashCommand[]> {
    if ((this.conn === null || !this.conn.running) && this.handshake === null) {
      try {
        await this.ensureStarted()
      } catch {
        return []
      }
    }
    const conn = this.conn
    if (conn === null || !conn.running) return this.handshake?.commands ?? []
    try {
      return decodeCommands(dataObject(await conn.request('get_commands')))
    } catch {
      return this.handshake?.commands ?? []
    }
  }

  /** Разбивка токенов контекста: оценка по `get_messages` + остаток (системный промпт и инструменты).
   *  Процесс не поднят — breakdown null (контекста ещё нет). */
  async contextBreakdown(): Promise<ContextBreakdownResult> {
    const conn = this.conn
    if (conn === null || !conn.running) return { ok: true, error: null, breakdown: null }
    try {
      const response = await conn.request('get_messages')
      if (!response.success) return { ok: false, error: response.error ?? 'get_messages failed', breakdown: null }
      const data = dataObject(response)
      const messages = Array.isArray(data['messages']) ? (data['messages'] as unknown[]) : []
      return { ok: true, error: null, breakdown: estimateContextBreakdown(messages) }
    } catch (err) {
      return { ok: false, error: errorMessage(err), breakdown: null }
    }
  }

  /** Сменить модель на живой сессии; до подъёма процесса — применится сразу после хендшейка.
   *  До подъёма процесса уровень тоже сразу берётся запомненный за новой моделью — иначе
   *  в контроле остаётся уровень предыдущей модели (restore из map здесь, а не после старта). */
  async setModel(key: string): Promise<PromptResult> {
    const conn = this.conn
    if (conn === null || !conn.running) {
      this.desiredModel = key
      const remembered = this.getSettings().thinkingLevelByModel?.[key]
      this.desiredThinkingLevel = typeof remembered === 'string' && remembered.length > 0 ? remembered : null
      this.status(this.lastState)
      return { ok: true, error: null }
    }
    const result = await this.applyModelKey(key)
    if (result.ok && this.handshake !== null) {
      // desiredThinkingLevel не отстаёт от живого состояния: после рестарта процесса хендшейк
      // не должен применять уровень, выбранный для предыдущей модели.
      this.desiredThinkingLevel = this.handshake.thinkingLevel
    }
    return result
  }

  /** set_model + обновить handshake/контекстное окно + перечитать уровни thinking.
   *  explicitLevel (handoff) — уровень, выбранный для этой модели явно: он важнее запомненного. */
  private async applyModelKey(key: string, explicitLevel?: string | null): Promise<PromptResult> {
    const conn = this.conn
    if (conn === null || !conn.running || this.handshake === null) return { ok: false, error: 'pi connection is not running' }
    const model = this.handshake.models.find((m) => `${m.provider}/${m.id}` === key)
    try {
      const response = await conn.request('set_model', {
        provider: model?.provider ?? key.split('/')[0] ?? key,
        modelId: model?.id ?? key.split('/')[1] ?? key
      })
      if (!response.success) {
        return { ok: false, error: `set_model failed: ${response.error ?? 'no details'}` }
      }
      if (model !== undefined) {
        this.handshake = { ...this.handshake, model }
        if (this.translator !== null) this.translator.contextWindow = model.contextWindow
      }
      await this.refreshThinkingState()
      // pi при смене модели клампит уровень — возвращаем явный (handoff), иначе ранее выбранный для этой модели.
      const explicit = explicitLevel !== undefined && explicitLevel !== null ? explicitLevel : null
      const remembered =
        explicit !== null && this.handshake !== null && this.handshake.thinkingLevels.includes(explicit)
          ? explicit
          : this.getSettings().thinkingLevelByModel?.[key]
      if (
        this.handshake !== null &&
        typeof remembered === 'string' &&
        remembered.length > 0 &&
        this.handshake.thinkingLevels.includes(remembered) &&
        this.handshake.thinkingLevel !== remembered
      ) {
        await this.setThinkingLevel(remembered)
      }
      await this.probeUsage(conn)
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  /** Fire the extension usage command only for its provider, and only when get_commands lists it.
   *  An unknown `/command` would be sent to the model as a normal prompt. */
  private async probeUsage(conn: PiConnection): Promise<void> {
    const provider = this.handshake?.model?.provider ?? null
    if (provider === null || provider === this.usageProbedProvider) return
    const message = usagePromptFor(provider, this.handshake?.commands ?? [])
    this.usageProbedProvider = provider
    if (message === null) return
    try {
      await conn.request('prompt', { message })
    } catch {
      // Cosmetic: a failed probe must not take down the session.
    }
  }

  /** Сменить уровень thinking; до подъёма процесса применится в хендшейке. */
  async setThinkingLevel(level: string): Promise<PromptResult> {
    this.desiredThinkingLevel = level
    const conn = this.conn
    if (conn === null || !conn.running) {
      this.rememberThinkingLevel(level)
      this.status(this.lastState)
      return { ok: true, error: null }
    }
    try {
      const response = await conn.request('set_thinking_level', { level })
      if (!response.success) {
        return { ok: false, error: `set_thinking_level failed: ${response.error ?? 'no details'}` }
      }
      if (this.handshake !== null) this.handshake = { ...this.handshake, thinkingLevel: level }
      this.rememberThinkingLevel(level)
      await this.refreshThinkingState()
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  /** Запомнить выбор уровня thinking за текущей моделью (до подъёма процесса — за желаемой). */
  private rememberThinkingLevel(level: string): void {
    const key = this.handshake !== null ? modelKey(this.handshake.model) : this.desiredModel
    if (key !== null) this.onThinkingLevelChosen?.(key, level)
  }

  /** Перечитать каталог моделей — после ручной правки models.json. pi держит каталог в памяти:
   *  снапшот `get_available_models` обновляет только `ModelRegistry.refresh()`, дёргаем его
   *  сервисной командой вшитого расширения, затем забираем свежий снапшот и пушим статус
   *  (заодно освежается кэш каталога в PiHost). */
  async refreshModelCatalog(): Promise<void> {
    const conn = this.conn
    if (conn === null || !conn.running || this.handshake === null) return
    try {
      // Без команды в списке не шлём: неизвестный `/command` pi передал бы модели как обычный промпт.
      if (this.handshake.commands.some((c) => c.name === MODELS_REFRESH_COMMAND)) {
        const refreshResponse = await conn.request('prompt', { message: `/${MODELS_REFRESH_COMMAND}` })
        if (!refreshResponse.success) return
      }
      const modelsRaw = dataObject(await conn.request('get_available_models'))['models']
      if (!Array.isArray(modelsRaw)) return
      const models: PiModelInfo[] = []
      for (const entry of modelsRaw) {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
        const decoded = decodeModel(entry as PiJsonObject)
        if (decoded !== null) models.push(decoded)
      }
      this.handshake = { ...this.handshake, models }
      this.status(this.lastState)
    } catch {
      // Процесс мог уйти — рестарт пройдёт через обычный путь с новым хендшейком.
    }
  }

  /** Перечитать уровни thinking и текущий уровень; обновляет статус с моделью/уровнями. */
  private async refreshThinkingState(): Promise<void> {
    const conn = this.conn
    if (conn === null || !conn.running || this.handshake === null) return
    const levelsResponse = await conn.request('get_available_thinking_levels')
    const levelsData: PiJsonObject =
      levelsResponse.data !== null && typeof levelsResponse.data === 'object' && !Array.isArray(levelsResponse.data)
        ? (levelsResponse.data as PiJsonObject)
        : {}
    const levels = Array.isArray(levelsData['levels'])
      ? levelsData['levels'].filter((l): l is string => typeof l === 'string')
      : []
    const state = await conn.request('get_state')
    const stateData: PiJsonObject =
      state.data !== null && typeof state.data === 'object' && !Array.isArray(state.data)
        ? (state.data as PiJsonObject)
        : {}
    const current = typeof stateData['thinkingLevel'] === 'string' ? stateData['thinkingLevel'] : null
    this.handshake = { ...this.handshake, thinkingLevels: levels, thinkingLevel: current }
    this.status(this.lastState)
  }

  private async sendPrompt(text: string, images: string[], behavior?: PromptBehavior): Promise<PromptResult> {
    const conn = this.conn
    if (conn === null || !conn.running) return { ok: false, error: 'pi connection is not running' }
    // Чекпоинт кода до отправки: слот = текущее число user-промптов ветки (этот промпт займёт его).
    let capturedSlot: number | null = null
    if (this.checkpoints !== null && this.nextPromptSlot !== null) {
      await this.ensureCheckpointsLoaded()
      const slot = this.nextPromptSlot
      const snapshot = await this.checkpoints.capture(this.project)
      if (snapshot.ok && snapshot.sha !== null) {
        this.checkpointsMap.set(slot, { sha: snapshot.sha, ts: Date.now() })
        capturedSlot = slot
        this.persistCheckpoints()
      }
      this.nextPromptSlot = slot + 1
    }
    // Ход, начатый этим prompt'ом — «свой»; agent_start без него — внешний ход (nudge субагента,
    // follow_up из pi) — петля его не считает продолжением работы пользователя.
    if (behavior === undefined) this.ownPromptPending = true
    const fields: PiJsonObject = { message: text }
    // Модель без `input: image` картинку не примет — остаётся ссылка `@путь` в тексте.
    if (images.length > 0 && (this.handshake?.model?.imageInput ?? false)) {
      const blocks = await readAttachmentImages(this.project, this.getSettings(), images)
      if (blocks.length > 0) fields['images'] = blocks
    }
    // steer/follow_up только во время хода; ход кончился — обычный prompt (начнёт новый ход).
    const command = behavior === 'steer' && this.streaming ? 'steer' : behavior === 'followUp' && this.streaming ? 'follow_up' : 'prompt'
    const response = await conn.request(command, fields)
    if (!response.success) {
      if (behavior === undefined) this.ownPromptPending = false
      this.checkTurnPending = false
      if (capturedSlot !== null) {
        // Промпт не принят — записи в сессии нет, слот останется дырой (rewind по нему даст откат только сессии).
        this.checkpointsMap.delete(capturedSlot)
        this.persistCheckpoints()
      }
      const error = `${response.command} failed: ${response.error ?? 'no details'}`
      this.status('error', error)
      return { ok: false, error }
    }
    return { ok: true, error: null }
  }

  async prompt(text: string, images: string[] = [], behavior?: PromptBehavior): Promise<PromptResult> {
    this.holdIdleKill()
    try {
      await this.ensureStarted()
      await this.maybeGenerateTitle(text)
      return await this.sendPrompt(text, images, behavior)
    } catch (err) {
      const message = errorMessage(err)
      return { ok: false, error: message }
    } finally {
      this.releaseIdleKill()
    }
  }

  /** Редактирование отправленного промпта (порт Rewind из jb-pi): выделенного RPC нет —
   *  `fork {entryId}` переводит pi на новую ветку-сессию (старый файл не трогается),
   *  затем обычный prompt с новым текстом. История после сообщения стирается.
   *  occurrence — номер вхождения текста среди user-промптов активной ветки с конца (0 = последнее). */
  async editPrompt(text: string, occurrence: number, newText: string): Promise<PromptResult> {
    if (this.streaming) return { ok: false, error: 'Session is busy — wait for the current turn to finish' }
    this.holdIdleKill()
    try {
      await this.ensureStarted()
      const conn = this.conn
      if (conn === null || !conn.running) return { ok: false, error: 'pi connection is not running' }
      const entryId = await this.findUserPromptEntryId(conn, text, occurrence)
      if (entryId === null) return { ok: false, error: 'Prompt not found in session history' }
      const forkResponse = await conn.request('fork', { entryId })
      if (!forkResponse.success) {
        return { ok: false, error: `fork failed: ${forkResponse.error ?? 'no details'}` }
      }
      if (
        typeof forkResponse.data === 'object' &&
        forkResponse.data !== null &&
        (forkResponse.data as PiJsonObject)['cancelled'] === true
      ) {
        return { ok: false, error: 'Edit was cancelled' }
      }
      await this.applyForkedState(conn)
      return await this.sendPrompt(newText, [])
    } catch (err) {
      const message = errorMessage(err)
      return { ok: false, error: message }
    } finally {
      this.releaseIdleKill()
    }
  }

  /** Откат сессии и кода к чекпоинту (порт Rewind из jb-pi + откат кода): точка — user-промпт,
   *  следующий за ответом агента — fork переводит pi на новую ветку-сессию без всей истории после
   *  этого ответа, а рабочий дерево восстанавливается из снапшота, снятого перед тем промптом
   *  (текущее состояние уходит в git stash). occurrence — как в editPrompt. */
  async rewind(text: string, occurrence: number): Promise<RewindResult> {
    if (this.streaming) return { ok: false, error: 'Session is busy — wait for the current turn to finish', codeRestored: null }
    this.holdIdleKill()
    try {
      await this.ensureStarted()
      const conn = this.conn
      if (conn === null || !conn.running) return { ok: false, error: 'pi connection is not running', codeRestored: null }
      const messages = await this.fetchForkMessages(conn)
      const target = matchPromptFromTail(messages, text, occurrence)
      if (target < 0) return { ok: false, error: 'Prompt not found in session history', codeRestored: null }
      let codeRestored: boolean | null = null
      if (this.checkpoints !== null) {
        await this.ensureCheckpointsLoaded()
        const checkpoint = this.checkpointsMap.get(target)
        if (checkpoint === undefined) {
          codeRestored = false
        } else {
          const restored = await this.checkpoints.restore(this.project, checkpoint.sha)
          if (!restored.ok) return { ok: false, error: `Code restore failed: ${restored.error}`, codeRestored: false }
          codeRestored = true
        }
      }
      const forkResponse = await conn.request('fork', { entryId: messages[target].entryId })
      if (!forkResponse.success) {
        const note = codeRestored === true ? ' (code was rolled back; the previous state is in git stash)' : ''
        return { ok: false, error: `fork failed: ${forkResponse.error ?? 'no details'}${note}`, codeRestored }
      }
      if (
        typeof forkResponse.data === 'object' &&
        forkResponse.data !== null &&
        (forkResponse.data as PiJsonObject)['cancelled'] === true
      ) {
        const note = codeRestored === true ? ' (code was rolled back; the previous state is in git stash)' : ''
        return { ok: false, error: `Rewind was cancelled${note}`, codeRestored }
      }
      await this.applyForkedState(conn)
      for (const slot of [...this.checkpointsMap.keys()]) {
        if (slot >= target) this.checkpointsMap.delete(slot)
      }
      this.persistCheckpoints()
      return { ok: true, error: null, codeRestored }
    } catch (err) {
      const message = errorMessage(err)
      return { ok: false, error: message, codeRestored: null }
    } finally {
      this.releaseIdleKill()
    }
  }

  /** Форк/клон при старте на файле родительской сессии: точка — user-промпт активной ветки
   *  (ответ агента перед ним остаётся в ветке); null — clone всей сессии. */
  private async branchAtStart(conn: PiConnection): Promise<void> {
    const spec = this.forkSpec
    if (spec === undefined) return
    if (spec.userText === null) {
      const response = await conn.request('clone', {})
      if (!response.success) throw new Error(`clone failed: ${response.error ?? 'no details'}`)
      return
    }
    const entryId = await this.findUserPromptEntryId(conn, spec.userText, spec.occurrence)
    if (entryId === null) throw new Error('Prompt not found in session history')
    const response = await conn.request('fork', { entryId })
    if (!response.success) throw new Error(`fork failed: ${response.error ?? 'no details'}`)
  }

  /** entryId промпта в активной ветке: get_entries → цепочка parentId от leafId → матч по тексту с конца. */
  private async findUserPromptEntryId(conn: PiConnection, text: string, occurrence: number): Promise<string | null> {
    const response = await conn.request('get_entries')
    if (!response.success) return null
    const data: PiJsonObject =
      response.data !== null && typeof response.data === 'object' && !Array.isArray(response.data)
        ? (response.data as PiJsonObject)
        : {}
    const entries = Array.isArray(data['entries']) ? (data['entries'] as unknown[]) : []
    const byId = new Map<string, PiJsonObject>()
    for (const entry of entries) {
      if (typeof entry !== 'object' || entry === null) continue
      const record = entry as PiJsonObject
      const id = record['id']
      if (typeof id === 'string') byId.set(id, record)
    }
    let cursor: unknown = data['leafId']
    const prompts: { id: string; text: string }[] = []
    while (typeof cursor === 'string' && byId.has(cursor)) {
      const entry = byId.get(cursor)
      if (entry === undefined) break
      const promptText = userPromptText(entry)
      if (promptText !== null) prompts.push({ id: cursor, text: promptText })
      cursor = entry['parentId']
    }
    // Матч с конца (как matchPromptIds в jb-pi): начало ленты расходится после компакции.
    let seen = 0
    for (const prompt of prompts) {
      if (prompt.text.trim() === text.trim()) {
        if (seen === occurrence) return prompt.id
        seen++
      }
    }
    return null
  }

  /** После fork pi живёт в новом файле сессии — обновляем путь/id, чтобы рестарт и панель видели ветку. */
  private async applyForkedState(conn: PiConnection): Promise<void> {
    const state = await conn.request('get_state')
    const data: PiJsonObject =
      state.data !== null && typeof state.data === 'object' && !Array.isArray(state.data)
        ? (state.data as PiJsonObject)
        : {}
    const sessionFile = data['sessionFile']
    if (typeof sessionFile === 'string' && sessionFile.length > 0) this.sessionFile = sessionFile
    this.syncDaemonKey(conn)
    const sessionId = data['sessionId']
    if (this.handshake !== null && typeof sessionId === 'string' && sessionId.length > 0) {
      this.handshake = { ...this.handshake, sessionId }
    }
    await this.syncPromptSlot(conn)
    this.status(this.lastState)
  }

  /** User-промпты активной ветки (get_fork_messages) — цели отката и слоты чекпоинтов. */
  private async fetchForkMessages(conn: PiConnection): Promise<{ entryId: string; text: string }[]> {
    const response = await conn.request('get_fork_messages')
    if (!response.success) return []
    const data = dataObject(response)
    const messages = Array.isArray(data['messages']) ? data['messages'] : []
    const result: { entryId: string; text: string }[] = []
    for (const message of messages) {
      if (typeof message !== 'object' || message === null) continue
      const record = message as PiJsonObject
      const entryId = record['entryId']
      const text = record['text']
      if (typeof entryId === 'string' && typeof text === 'string') result.push({ entryId, text })
    }
    return result
  }

  /** Слот следующего промпта = число user-промптов активной ветки (для чекпоинтов кода). */
  private async syncPromptSlot(conn: PiConnection): Promise<void> {
    if (this.checkpoints === null) return
    this.nextPromptSlot = (await this.fetchForkMessages(conn)).length
  }

  private ensureCheckpointsLoaded(): Promise<void> {
    if (this.checkpointsLoaded === null) this.checkpointsLoaded = this.loadCheckpoints()
    return this.checkpointsLoaded
  }

  private async loadCheckpoints(): Promise<void> {
    if (this.checkpoints === null || this.sessionFile === null) return
    this.checkpointsMap = await this.checkpoints.load(this.sessionFile)
  }

  private persistCheckpoints(): void {
    if (this.checkpoints === null || this.sessionFile === null) return
    void this.checkpoints.save(this.sessionFile, this.checkpointsMap).catch(() => {})
  }

  /** Первое сообщение новой сессии: одноразовый pi с той же моделью придумывает название 2-3 слова,
   *  затем оно ставится через rename (set_session_name). Любая неудача — промпт уходит без названия. */
  private async maybeGenerateTitle(message: string): Promise<void> {
    if (!advancedFlag(this.getSettings(), this.project, 'autoSessionRename')) return
    if (this.titleGenerated || this.sessionName !== null || this.firstUserText !== null) return
    this.titleGenerated = true
    const model = modelKey(this.handshake?.model)
    if (model === null) return
    try {
      const [created, extensionPaths] = await Promise.all([
        this.createBackend(this.project, this.getSettings()),
        this.listProviderExtensions(this.project, this.getSettings()).catch(() => [] as string[])
      ])
      if (created.backend === null) return
      const title = await generateSessionTitle(
        created.backend.spawner,
        this.project.dir,
        model,
        message,
        extensionPaths
      )
      const name = title ?? fallbackTitle(message)
      if (name.length > 0 && this.sessionName === null) await this.rename(name)
    } catch {
      // название не критично — молча продолжаем с эвристическим заголовком
    }
  }

  /** Файл сессии стал известен/изменился (хендшейк новой сессии, fork): rekey у демона — без него
   *  рестарт не найдёт ребёнка для attach; колбэк обновляет сохранённую вкладку восстановления. */
  private syncDaemonKey(conn: PiConnection): void {
    const sessionFile = this.sessionFile
    if (sessionFile === null) return
    const sessionKey = conn.daemonSessionKey
    if (sessionKey !== null) void getDaemonClient()?.rekey(sessionKey, sessionFile).catch(() => {})
    this.onSessionFile?.(sessionFile, sessionKey)
  }

  dispose(): void {
    this.clearPendingDialogs()
    this.cancelTurnEndTimer()
    this.cancelResolveTimer()
    this.cancelIdleKill()
    if (this.startPromise !== null) {
      // Старт в полёте: ребёнок появится после — закрыть/отвязать и его, иначе осиротеет в демоне.
      void this.startPromise.then(() => {
        this.conn?.close()
        this.conn = null
      }).catch(() => {})
      return
    }
    this.conn?.close()
    this.conn = null
  }

  /** Отключение от сессии без остановки процесса (крестик вкладки во время хода): ребёнок демона
   *  живёт, повторное открытие вкладки аттачится к нему. Возвращает ключ ребёнка в демоне
   *  (null — локальный спавн/не запущен) — по нему вотчер демона закроет сессию после хода.
   *  Отвязать без демона нельзя (процесс осиротеет) — локальный спавн останавливается. */
  detach(): string | null {
    this.clearPendingDialogs()
    this.cancelTurnEndTimer()
    this.cancelResolveTimer()
    this.cancelIdleKill()
    if (this.startPromise !== null) {
      // Старт в полёте: отвязка осиротит ребёнка — останавливаем (dispose сам закроет после старта).
      this.dispose()
      return null
    }
    const sessionKey = this.conn?.daemonSessionKey ?? null
    if (sessionKey === null) {
      this.dispose()
      return null
    }
    this.conn?.detach()
    this.conn = null
    return sessionKey
  }

  /** dispose() и ожидание выхода процесса (с таймаутом) — чтобы каталог перестал быть занятым
   *  перед `git worktree remove`. */
  async disposeAndWait(): Promise<void> {
    if (this.startPromise !== null) await this.startPromise.catch(() => {})
    const conn = this.conn
    this.dispose()
    await conn?.waitForExit()
  }
}
