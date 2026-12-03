/** BrowserService: табы встроенного браузера в main (WebContentsView на contentView главного
 *  окна, по шаблону TerminalService: Map<id, entry>, create/close/disposeAll, события наружу).
 *  Изоляция — собственная сессия-партиция `persist:browser-<profileId>` (куки/кэш/storage
 *  отдельно от системного Chrome и от webContents приложения). new-window (target=_blank)
 *  превращается в новый фоновый таб того же профиля. Electron-зависимость дефолтной фабрики —
 *  ленивая (optionalElectron): общий чанк (bootstrap → register) грузится и в headless-режиме
 *  на чистом node, статический import 'electron' там убил бы весь чанк. */
import { randomUUID } from 'node:crypto'
import { optionalElectron } from '../electron-optional'
import type { BrowserHistoryStore } from './browser-history'
import type { BrowserZoomStore } from './browser-zoom'
import type { BrowserRect, BrowserTabEvent, BrowserTabInfo } from '../../shared/ipc-contracts'
import { ZOOM_LEVELS as ZOOM_LEVELS_SHARED, ZOOM_MAX, ZOOM_MIN, zoomLevelForPercent } from '../../shared/browser-zoom-levels'

/** Минимальный webContents таба: реальный Electron WebContents или фейк тестов. */
export interface WebContentsLike {
  loadURL(url: string): Promise<void>
  getURL(): string
  getTitle(): string
  goBack(): void
  goForward(): void
  reload(): void
  stop(): void
  close(): void
  isLoading(): boolean
  navigationHistory: { canGoBack(): boolean; canGoForward(): boolean }
  setAudioMuted(muted: boolean): void
  getZoomLevel(): number
  setZoomLevel(level: number): void
  setDevToolsWebContents(devTools: unknown): void
  openDevTools(options: { mode: 'detach' }): void
  closeDevTools(): void
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void
  on(event: string, listener: (...args: unknown[]) => void): void
  removeAllListeners(): void
}

/** Минимальный WebContentsView: реальный Electron или фейк тестов. */
export interface WebContentsViewLike {
  webContents: WebContentsLike
  setBounds(rect: BrowserRect): void
}

/** Минимальное главное окно: contentView принимает/отпускает view таба. Параметры —
 *  unknown: реальный View требует своих свойств (on/off/…), контравариантность иначе ломает
 *  присваивание BrowserWindow → BrowserWindowLike. */
export interface BrowserWindowLike {
  contentView: {
    addChildView(view: unknown): void
    removeChildView(view: unknown): void
  }
}

export type ViewFactory = (partition: string) => WebContentsViewLike | null
export type WindowProvider = () => BrowserWindowLike | null

export interface BrowserEvents {
  onTabEvent: (id: string, event: BrowserTabEvent) => void
}

/** Дефолтная фабрика: настоящий WebContentsView с изолированной партицией. null —
 *  electron недоступен (headless на чистом node) — браузер не работает. */
export function defaultViewFactory(partition: string): WebContentsViewLike | null {
  const electron = optionalElectron()
  if (electron === null || typeof electron.WebContentsView !== 'function') return null
  return new electron.WebContentsView({
    webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true }
  })
}

interface TabEntry {
  view: WebContentsViewLike
  info: BrowserTabInfo
  profileId: string
  /** Последние границы (renderer присылает по ресайзу); применяются при активации. */
  bounds: BrowserRect | null
  /** Зум задан до первой навигации (webContents.getURL() ещё пуст) — сохранить по origin
   *  навигации и применить к текущему view. */
  pendingZoom: number | null
}

/** Origin URL для per-origin зума; null — пустой/неполный URL (about:blank и т.п.). */
function originOf(url: string): string | null {
  if (url === '') return null
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return u.origin
  } catch {
    return null
  }
}

/** Лимит табов: new-window-цепочки (реклама/редиректы) не должны съедать память. */
const TABS_MAX = 32

/** Открытый док DevTools: таб + его view (док внизу панели браузера).
 *  View одноразовый: Electron фиксирует devtools-webContents инспектируемой цели при первом
 *  openDevTools, поэтому переиспользование уже служившего дока (или повторный
 *  setDevToolsWebContents) даёт док без инспектора. При закрытии webContents дока закрывается,
 *  при открытии создаётся новый. */
interface DevToolsEntry {
  inspectedTabId: string
  view: WebContentsViewLike
  /** View привязан к окну (detachActive открепляет, повторный remove не нужен). */
  attached: boolean
}

/** Лестница зума как в Chrome: уровень Chromium → проценты (уровень n ≈ 1.1^n, далее —
 *  стандартные дискретные ступени). Шаг меню — соседняя ступень. */
const ZOOM_LEVELS = ZOOM_LEVELS_SHARED

/** Лимит стека закрытых табов (переоткрытие, как в Chrome). */
const CLOSED_MAX = 25

/** Закрытый таб в стеке переоткрытия. */
interface ClosedTab {
  url: string
  title: string
  profileId: string
}

export class BrowserService {
  private readonly tabs = new Map<string, TabEntry>()
  private activeId: string | null = null
  private readonly closed: ClosedTab[] = []
  private devTools: DevToolsEntry | null = null
  /** Последние границы дока: применяются сразу при открытии/смене таба. */
  private devToolsBounds: BrowserRect | null = null

  constructor(
    private readonly events: BrowserEvents,
    private readonly getWindow: WindowProvider = () => null,
    private readonly createView: ViewFactory = defaultViewFactory,
    private readonly history: BrowserHistoryStore | null = null,
    private readonly zoom: BrowserZoomStore | null = null
  ) {}

  /** Новый таб в фоне (view не привязывается к окну — активация отдельным вызовом). */
  create(url: string, profileId = 'default'): BrowserTabInfo | null {
    if (this.getWindow() === null) return null
    if (this.tabs.size >= TABS_MAX) return null
    const view = this.createView(`persist:browser-${profileId}`)
    if (view === null) return null
    const info: BrowserTabInfo = {
      id: randomUUID(),
      url,
      title: '',
      favicon: null,
      audio: false,
      muted: false,
      loading: true,
      canGoBack: false,
      canGoForward: false,
      profileId,
      zoomLevel: 0,
      devToolsOpen: false,
      inspecting: false
    }
    const entry: TabEntry = { view, info, profileId, bounds: null, pendingZoom: null }
    this.wire(info.id, entry)
    // Сохранённый per-origin зум применяется и при первой навигации (wire/navigated),
    // и здесь — чтобы снапшот таба был с верным уровнем сразу.
    const startOrigin = originOf(url)
    if (startOrigin !== null) {
      const level = this.zoom?.getZoomLevel(profileId, startOrigin) ?? 0
      if (level !== 0) {
        view.webContents.setZoomLevel(level)
        info.zoomLevel = level
      }
    }
    view.webContents.setWindowOpenHandler((details) => {
      this.openNewTab(details.url, profileId)
      return { action: 'deny' }
    })
    this.tabs.set(info.id, entry)
    void view.webContents.loadURL(url).catch(() => {})
    this.events.onTabEvent(info.id, { type: 'created', tab: { ...info } })
    return { ...info }
  }

  list(): BrowserTabInfo[] {
    return Array.from(this.tabs.values(), (entry) => ({ ...entry.info }))
  }

  /** Живой webContents таба (CDP-прокси цепляется к его debugger); null — таб неизвестен. */
  webContentsOf(id: string): WebContentsLike | null {
    return this.tabs.get(id)?.view.webContents ?? null
  }

  /** Element-pick flag. false — unknown tab. Repeating the current value does not emit. */
  setInspecting(id: string, on: boolean): boolean {
    const entry = this.tabs.get(id)
    if (entry === undefined) return false
    if (entry.info.inspecting === on) return true
    entry.info = { ...entry.info, inspecting: on }
    this.events.onTabEvent(id, { type: 'inspect', on })
    return true
  }

  shownTabId(): string | null {
    return this.activeId
  }

  /** Активировать таб (view привязывается к окну и получает сохранённые границы);
   *  null — открепить активный (панель закрыта). */
  activate(id: string | null): boolean {
    if (id === null) {
      this.detachActive(this.getWindow())
      this.activeId = null
      return true
    }
    const entry = this.tabs.get(id)
    if (entry === undefined) return false
    if (this.activeId === id) {
      if (entry.bounds !== null) entry.view.setBounds(entry.bounds)
      return true
    }
    this.detachActive(this.getWindow())
    this.activeId = id
    const win = this.getWindow()
    if (win !== null) {
      win.contentView.addChildView(entry.view)
      if (entry.bounds !== null) entry.view.setBounds(entry.bounds)
      // Открытый док DevTools следует за активным табом: при смене таба он закрывается
      // и заново открывается над новым (view уже откреплён detachActive выше).
      if (this.devTools !== null && this.devTools.inspectedTabId !== id) {
        this.closeDevTools(this.devTools.inspectedTabId)
        this.toggleDevTools(id)
      } else if (this.devTools !== null) {
        const view = this.devTools.view
        win.contentView.addChildView(view)
        this.devTools.attached = true
        if (this.devToolsBounds !== null) view.setBounds(this.devToolsBounds)
      }
    }
    return true
  }

  close(id: string): void {
    const entry = this.tabs.get(id)
    if (entry === undefined) return
    if (this.devTools !== null && this.devTools.inspectedTabId === id) this.closeDevTools(id)
    if (this.activeId === id) {
      this.detachActive(this.getWindow())
      this.activeId = null
    }
    this.tabs.delete(id)
    entry.view.webContents.removeAllListeners()
    entry.view.webContents.close()
    // about:blank в стек переоткрытия не попадает — восстанавливать пустую вкладку незачем.
    if (entry.info.url !== '' && entry.info.url !== 'about:blank') {
      this.closed.unshift({ url: entry.info.url, title: entry.info.title, profileId: entry.profileId })
      if (this.closed.length > CLOSED_MAX) this.closed.length = CLOSED_MAX
    }
    this.events.onTabEvent(id, { type: 'closed' })
    this.events.onTabEvent('', { type: 'closed-changed', count: this.closed.length })
  }

  /** Переоткрыть последний закрытый таб (тот же URL и профиль); null — стек пуст/таб не создался.
   *  Из стека элемент извлекается только при успешном создании. */
  reopenLast(): BrowserTabInfo | null {
    const last = this.closed[0]
    if (last === undefined) return null
    const tab = this.create(last.url, last.profileId)
    if (tab === null) return null
    this.closed.shift()
    this.events.onTabEvent('', { type: 'closed-changed', count: this.closed.length })
    return tab
  }

  /** Размер стека закрытых табов (для состояния кнопки переоткрытия). */
  closedCount(): number {
    return this.closed.length
  }

  navigate(id: string, url: string): boolean {
    const entry = this.tabs.get(id)
    if (entry === undefined) return false
    void entry.view.webContents.loadURL(url).catch(() => {})
    return true
  }

  back(id: string): boolean {
    const entry = this.tabs.get(id)
    if (entry === undefined) return false
    entry.view.webContents.goBack()
    return true
  }

  forward(id: string): boolean {
    const entry = this.tabs.get(id)
    if (entry === undefined) return false
    entry.view.webContents.goForward()
    return true
  }

  reload(id: string): boolean {
    const entry = this.tabs.get(id)
    if (entry === undefined) return false
    entry.view.webContents.reload()
    return true
  }

  /** Переключить глушение звука таба (индикатор audible продолжает приходить audio-state-changed;
   *  Electron не отдаёт состояние заглушения обратно — оно живёт в info таба). */
  toggleMute(id: string): boolean {
    const entry = this.tabs.get(id)
    if (entry === undefined) return false
    const muted = !entry.info.muted
    entry.view.webContents.setAudioMuted(muted)
    entry.info = { ...entry.info, muted }
    this.events.onTabEvent(id, { type: 'audio', audible: entry.info.audio, muted })
    return true
  }

  /** Уровень зума таба (уровни Chromium: 0 = 100%). */
  zoomLevel(id: string): number | null {
    const entry = this.tabs.get(id)
    if (entry === undefined) return null
    return entry.view.webContents.getZoomLevel()
  }

  /** Установить зум таба по процентам (100 = обычный; ближайшая ступень лестницы) и
   *  запомнить для его origin (журнал browser-zoom.json). */
  setZoomPercent(id: string, percent: number): number | null {
    if (!Number.isFinite(percent)) return null
    return this.setZoomLevel(id, zoomLevelForPercent(percent))
  }

  /** Установить зум таба и запомнить для его origin (журнал browser-zoom.json). */
  setZoomLevel(id: string, level: number): number | null {
    const entry = this.tabs.get(id)
    if (entry === undefined) return null
    const clamped = Math.min(Math.max(level, ZOOM_MIN), ZOOM_MAX)
    let best = 0
    let bestDiff = Number.POSITIVE_INFINITY
    for (const step of ZOOM_LEVELS) {
      const diff = Math.abs(step - clamped)
      if (diff < bestDiff) {
        bestDiff = diff
        best = step
      }
    }
    entry.view.webContents.setZoomLevel(best)
    entry.info = { ...entry.info, zoomLevel: best }
    const origin = originOf(entry.view.webContents.getURL())
    if (origin !== null) {
      this.zoom?.setZoomLevel(entry.profileId, origin, best)
      entry.pendingZoom = null
    } else {
      entry.pendingZoom = best
    }
    this.events.onTabEvent(id, { type: 'zoom', level: best })
    return best
  }

  /** Зум активного/указанного таба на ступень меню (in/out/reset). */
  zoomStep(id: string, action: 'in' | 'out' | 'reset'): number | null {
    const current = this.zoomLevel(id)
    if (current === null) return null
    if (action === 'reset') return this.setZoomLevel(id, 0)
    const sorted = [...ZOOM_LEVELS].sort((a, b) => a - b)
    if (action === 'in') {
      const next = sorted.find((level) => level > current)
      return next === undefined ? current : this.setZoomLevel(id, next)
    }
    const prev = sorted.filter((level) => level < current).at(-1)
    return prev === undefined ? current : this.setZoomLevel(id, prev)
  }

  /** Открыть/закрыть прикомандированный DevTools таба; результат — фактическое состояние дока
   *  (renderer не угадывает), null — таб неизвестен. Повторный вызов для того же таба закрывает. */
  toggleDevTools(id: string): boolean | null {
    const entry = this.tabs.get(id)
    if (entry === undefined) return null
    if (this.devTools !== null && this.devTools.inspectedTabId === id) {
      this.closeDevTools(id)
      return false
    }
    this.closeDevTools()
    const win = this.getWindow()
    if (win === null) return null
    const view = this.createView(`persist:browser-${entry.profileId}`)
    if (view === null) return null
    if (this.devToolsBounds !== null) view.setBounds(this.devToolsBounds)
    win.contentView.addChildView(view)
    const inspected = entry.view.webContents
    inspected.setDevToolsWebContents(view.webContents)
    inspected.openDevTools({ mode: 'detach' })
    this.devTools = { inspectedTabId: id, view, attached: true }
    entry.info = { ...entry.info, devToolsOpen: true }
    this.events.onTabEvent(id, { type: 'devtools', open: true })
    return true
  }

  /** Границы дока DevTools в координатах окна (renderer присылает по ресайзу). Живут в сервисе,
   *  чтобы новое открытие/смена таба не оставляла док нулевым. */
  setDevToolsBounds(rect: BrowserRect): void {
    const bounds: BrowserRect = {
      x: Math.max(0, Math.round(rect.x)),
      y: Math.max(0, Math.round(rect.y)),
      width: Math.max(0, Math.round(rect.width)),
      height: Math.max(0, Math.round(rect.height))
    }
    this.devToolsBounds = bounds
    if (this.devTools !== null) this.devTools.view.setBounds(bounds)
  }

  /** Закрыть док DevTools; tabId — таб, которому сообщать (inspected по умолчанию). */
  private closeDevTools(tabId?: string): void {
    if (this.devTools === null) return
    const dev = this.devTools
    this.devTools = null
    const win = this.getWindow()
    if (win !== null && dev.attached) win.contentView.removeChildView(dev.view)
    this.tabs.get(dev.inspectedTabId)?.view.webContents.closeDevTools()
    dev.view.webContents.close()
    const notifyId = tabId ?? dev.inspectedTabId
    const inspected = this.tabs.get(notifyId)
    if (inspected !== undefined) inspected.info = { ...inspected.info, devToolsOpen: false }
    this.events.onTabEvent(notifyId, { type: 'devtools', open: false })
  }

  /** Границы таба в координатах окна: запоминаются всегда, к активному применяются сразу. */
  setBounds(id: string, rect: BrowserRect): void {
    const entry = this.tabs.get(id)
    if (entry === undefined) return
    const bounds: BrowserRect = {
      x: Math.max(0, Math.round(rect.x)),
      y: Math.max(0, Math.round(rect.y)),
      width: Math.max(0, Math.round(rect.width)),
      height: Math.max(0, Math.round(rect.height))
    }
    entry.bounds = bounds
    if (this.activeId === id) entry.view.setBounds(bounds)
  }

  disposeAll(): void {
    for (const id of Array.from(this.tabs.keys())) this.close(id)
  }

  /** Закрыть все табы профиля (удаление профиля); из стека переоткрытия записи профиля
   *  тоже извлекаются — удалённый профиль не должен воскресать через reopen. */
  closeTabsOfProfile(profileId: string): void {
    const ids = Array.from(this.tabs.values())
      .filter((entry) => entry.profileId === profileId)
      .map((entry) => entry.info.id)
    for (const id of ids) this.close(id)
    for (let i = this.closed.length - 1; i >= 0; i--) {
      if (this.closed[i].profileId === profileId) this.closed.splice(i, 1)
    }
    this.events.onTabEvent('', { type: 'closed-changed', count: this.closed.length })
  }

  private detachActive(win: BrowserWindowLike | null): void {
    if (win === null) return
    if (this.activeId !== null) {
      const entry = this.tabs.get(this.activeId)
      if (entry !== undefined) win.contentView.removeChildView(entry.view)
    }
    // Закрытая панель не должна оставлять док DevTools привязанным к окну (сессия DevTools при
    // этом жива — повторное addChildView возвращает тот же инспектор).
    if (this.devTools !== null && this.devTools.attached) {
      win.contentView.removeChildView(this.devTools.view)
      this.devTools.attached = false
    }
  }

  /** new-window (target=_blank, window.open) — новый фоновый таб того же профиля. */
  private openNewTab(url: string, profileId: string): void {
    this.create(url, profileId)
  }

  private wire(id: string, entry: TabEntry): void {
    const wc = entry.view.webContents
    const patch = (partial: Partial<BrowserTabInfo>): BrowserTabInfo => {
      entry.info = { ...entry.info, ...partial }
      return { ...entry.info }
    }
    const navigated = (url: unknown): void => {
      if (typeof url !== 'string') return
      const info = patch({ url, canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward() })
      if (url !== 'about:blank') this.history?.record(entry.profileId, url)
      const origin = originOf(url)
      if (origin !== null) {
        // В Electron webContents.setZoomLevel действует на всю партицию (session-wide), поэтому
        // источник истины — свой per-origin журнал; снапшот таба сверяется с ним всегда,
        // setZoomLevel вызывается только при реальном расхождении.
        const level = entry.pendingZoom ?? this.zoom?.getZoomLevel(entry.profileId, origin) ?? 0
        const changed = level !== entry.info.zoomLevel
        if (level !== wc.getZoomLevel()) wc.setZoomLevel(level)
        if (changed) {
          entry.info = { ...entry.info, zoomLevel: level }
          this.events.onTabEvent(id, { type: 'zoom', level })
        }
        if (entry.pendingZoom !== null) {
          this.zoom?.setZoomLevel(entry.profileId, origin, entry.pendingZoom)
          entry.pendingZoom = null
        }
      }
      this.events.onTabEvent(id, { type: 'navigated', url: info.url, canGoBack: info.canGoBack, canGoForward: info.canGoForward })
    }
    wc.on('did-navigate', (...args: unknown[]) => navigated(args[1]))
    wc.on('did-navigate-in-page', (...args: unknown[]) => {
      if (args[2] === false) return
      navigated(args[1])
    })
    wc.on('page-title-updated', (...args: unknown[]) => {
      const title = args[1]
      if (typeof title !== 'string') return
      patch({ title })
      this.history?.setTitle(entry.profileId, entry.info.url, title)
      this.events.onTabEvent(id, { type: 'title', title })
    })
    wc.on('page-favicon-updated', (...args: unknown[]) => {
      const favicons = args[1]
      const url = Array.isArray(favicons) && typeof favicons.at(-1) === 'string' ? favicons.at(-1) : null
      patch({ favicon: url })
      this.events.onTabEvent(id, { type: 'favicon', url })
    })
    wc.on('audio-state-changed', (...args: unknown[]) => {
      const audible = args[1] === true
      const muted = args[2] === true
      patch({ audio: audible, muted })
      this.events.onTabEvent(id, { type: 'audio', audible, muted })
    })
    wc.on('did-start-loading', () => {
      patch({ loading: true })
      this.events.onTabEvent(id, { type: 'loading', loading: true })
    })
    wc.on('did-stop-loading', () => {
      patch({ loading: false })
      this.events.onTabEvent(id, { type: 'loading', loading: false })
    })
    wc.on('did-fail-load', (...args: unknown[]) => {
      const code = args[1]
      const description = typeof args[2] === 'string' ? args[2] : 'Load failed'
      // -3 (ERR_ABORTED) — отменённая навигация (например, новая loadURL), не ошибка;
      // подфреймы не репортим.
      if (code === -3 || args[4] === false) return
      this.events.onTabEvent(id, { type: 'failed', description })
    })
    wc.on('render-process-gone', () => {
      this.close(id)
    })
    wc.on('devtools-closed', () => {
      // Событие приходит асинхронно: закрытый ранее таб может сообщить о закрытии уже после
      // того, как док переприкомандирован к другому — закрывать можно только свой док.
      if (this.devTools !== null && this.devTools.inspectedTabId === id) this.closeDevTools(id)
    })
  }
}
