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
import type { BrowserRect, BrowserTabEvent, BrowserTabInfo } from '../../shared/ipc-contracts'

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
}

/** Лимит табов: new-window-цепочки (реклама/редиректы) не должны съедать память. */
const TABS_MAX = 32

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

  constructor(
    private readonly events: BrowserEvents,
    private readonly getWindow: WindowProvider = () => null,
    private readonly createView: ViewFactory = defaultViewFactory,
    private readonly history: BrowserHistoryStore | null = null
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
      loading: true,
      canGoBack: false,
      canGoForward: false,
      profileId
    }
    const entry: TabEntry = { view, info, profileId, bounds: null }
    this.wire(info.id, entry)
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
    }
    return true
  }

  close(id: string): void {
    const entry = this.tabs.get(id)
    if (entry === undefined) return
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
    if (win === null || this.activeId === null) return
    const entry = this.tabs.get(this.activeId)
    if (entry !== undefined) win.contentView.removeChildView(entry.view)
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
      patch({ audio: audible })
      this.events.onTabEvent(id, { type: 'audio', audible })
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
  }
}
