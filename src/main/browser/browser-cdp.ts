/** Мост BrowserService ↔ CdpProxyService: адаптер electron wc.debugger (структурная проверка —
 *  electron не импортирует, сервис тестируется на фейках), синхронизация табов в цели прокси
 *  и жизненный цикл: прокси жив, пока включён фича-флаг и есть хоть один таб. Порт можно
 *  закрепить переменной PIWRIGHT_BROWSER_CDP_PORT (смоки), иначе ephemeral. */
import type { BrowserTabEvent } from '../../shared/ipc-contracts'
import type { BrowserService } from './browser-service'
import { CdpProxyService, type CdpDebugger, type CdpProxyOptions, type CdpProxyTarget } from './cdp-proxy'

interface RawDebugger {
  attach(protocolVersion?: string): void
  isAttached(): boolean
  detach(): void
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>
  on(event: string, listener: (...args: unknown[]) => void): void
}

/** Структурный адаптер raw debugger'а (Electron или фейк) в CdpDebugger; null — не похож. */
export function debuggerAdapter(raw: unknown): CdpDebugger | null {
  if (raw === null || typeof raw !== 'object') return null
  const dbg = raw as Partial<RawDebugger>
  // bind обязателен: методы Electron-debugger завязаны на this, деструктуризация его рвёт.
  const attach = typeof dbg.attach === 'function' ? dbg.attach.bind(dbg) : null
  const detach = typeof dbg.detach === 'function' ? dbg.detach.bind(dbg) : null
  const sendCommand = typeof dbg.sendCommand === 'function' ? dbg.sendCommand.bind(dbg) : null
  const on = typeof dbg.on === 'function' ? dbg.on.bind(dbg) : null
  if (attach === null || detach === null || sendCommand === null || on === null) {
    return null
  }
  const isAttached = (): boolean => (typeof dbg.isAttached === 'function' ? dbg.isAttached() === true : false)
  return {
    attach: () => {
      if (!isAttached()) attach('1.3')
    },
    detach: () => {
      if (isAttached()) detach()
    },
    sendCommand: (method, params) => sendCommand(method, params ?? {}),
    onMessage: (cb) => {
      on('message', (...args: unknown[]) => {
        const method = args[1]
        if (typeof method === 'string') cb(method, args[2])
      })
    },
    onDetach: (cb) => {
      on('detach', () => cb())
    }
  }
}

export interface BrowserCdp {
  onTabEvent(id: string, event: BrowserTabEvent): void
  /** Фича-флаг: прокси поднимается/гасится вместе с ним; await — порт готов. */
  applyEnabled(enabled: boolean): Promise<void>
  /** Hold the tab debugger without a CDP client (inspect). false — unknown tab or no debugger. */
  hold(tabId: string): boolean
  release(tabId: string): void
  sendCommand(tabId: string, method: string, params?: Record<string, unknown>): Promise<unknown>
  onMessage(cb: (tabId: string, method: string, params: unknown) => void): () => void
  onAgentCommand(cb: (tabId: string, method: string) => void): () => void
  /** `localhost:PORT/<token>`; null — прокси не поднят (флаг выключен). Табов может не быть —
   *  агент создаёт их сам через /json/new (Target.createTarget), env сессии не должен
   *  зависеть от того, открыл ли пользователь вкладку до спавна. */
  endpoint(): string | null
  dispose(): void
}

export function createBrowserCdp(browser: BrowserService, options: CdpProxyOptions): BrowserCdp {
  const proxy = new CdpProxyService(options)
  proxy.createTab = (url) => browser.create(url)?.id ?? null
  proxy.closeTab = (id) => browser.close(id)
  proxy.tabIsShown = (id) => browser.shownTabId() === id
  const adapters = new WeakMap<object, CdpDebugger>()
  let enabled = false
  const preferredPort = Number(process.env['PIWRIGHT_BROWSER_CDP_PORT'] ?? '') || 0

  const targetOf = (tabId: string): CdpProxyTarget => ({
    id: tabId,
    getUrl: () => browser.webContentsOf(tabId)?.getURL() ?? '',
    getTitle: () => browser.webContentsOf(tabId)?.getTitle() ?? '',
    debugger: () => {
      const wc = browser.webContentsOf(tabId)
      if (wc === null) return null
      const raw = (wc as { debugger?: unknown }).debugger
      if (raw === undefined || raw === null) return null
      const cached = adapters.get(wc as object)
      if (cached !== undefined) return cached
      const created = debuggerAdapter(raw)
      if (created === null) return null
      adapters.set(wc as object, created)
      return created
    }
  })

  // Прокси жив при включённом флаге независимо от табов: env PIWRIGHT_BROWSER_CDP
  // инъектируется в сессию только на спавне, и сессия, заспавненная до открытия первой
  // вкладки, иначе никогда не получила бы доступ к браузеру.
  const sync = async (): Promise<void> => {
    const tabs = browser.list()
    if (enabled && !proxy.running) await proxy.start(preferredPort)
    proxy.setTargets(tabs.map((tab) => targetOf(tab.id)))
    if (!enabled) proxy.stop()
  }

  return {
    onTabEvent: () => {
      void sync()
    },
    applyEnabled: async (value) => {
      enabled = value
      await sync()
    },
    endpoint: () => proxy.endpoint(),
    hold: (tabId) => proxy.hold(tabId),
    release: (tabId) => proxy.release(tabId),
    sendCommand: (tabId, method, params) => proxy.sendCommand(tabId, method, params),
    onMessage: (cb) => proxy.onTargetMessage(cb),
    onAgentCommand: (cb) => proxy.onAgentCommand(cb),
    dispose: () => proxy.dispose()
  }
}
