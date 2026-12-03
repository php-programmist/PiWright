/** CDP-прокси над webContents.debugger (порт Orca PR stablyai/orca#856 в минимальном объёме):
 *  HTTP-эндпоинты /json/version и /json/list + WS-сервер, транслирующий клиентов playwright
 *  (connectOverCDP, @playwright/mcp) в debugger.sendCommand / события debugger.on('message').
 *  Electron не импортирует: цели приходят через setTargets (адаптер — в browser-cdp.ts),
 *  сервис тестируется на чистом node. Один порт на все табы (target-роутинг); протокольные
 *  домены Target/Browser/Storage синтезируются, сессионные команды уходят в debugger той
 *  страницы, чей sessionId. Слушает только 127.0.0.1, Host-заголовок проверяется
 *  (DNS-rebinding). Поверх этого — токен на запуск: HTTP только с префиксом
 *  `/<token>/`, WS только `/devtools/browser/<token>`. Browser.close игнорируется —
 *  агент не должен гасить окно приложения.
 *
 *  targetId целей — НАСТОЯЩИЙ id цели Chromium (резолвится через Target.getTargetInfo при
 *  регистрации): playwright требует инвариант «id главного фрейма == targetId», а frame id
 *  внутри ответов debugger — Chromium'овский, чужой id ломает _sessionForFrame. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { AddressInfo, Socket } from 'node:net'
import { WsConnection, wsAcceptKey } from '../remote/ws'

/** Минимальный интерфейс debugger'а страницы (реальный Electron wc.debugger или фейк тестов). */
export interface CdpDebugger {
  attach(): void
  detach(): void
  sendCommand(method: string, params: Record<string, unknown> | undefined): Promise<unknown>
  onMessage(cb: (method: string, params: unknown) => void): void
  onDetach(cb: () => void): void
}

/** Цель прокси: один таб браузера. Геттеры живые — info собирается в момент события. */
export interface CdpProxyTarget {
  id: string
  getUrl(): string
  getTitle(): string
  debugger(): CdpDebugger | null
}

export interface CdpProxyOptions {
  appVersion: string
  product: string
  userAgent: string
  jsVersion: string
}

interface ProxyClient {
  ws: WsConnection
  discover: boolean
  autoAttach: boolean
  /** sessionId → tabId. Сессии принадлежат соединению, как в настоящем CDP. */
  sessions: Map<string, string>
}

interface AttachedTarget {
  debugger: CdpDebugger
  /** Число живых сессий (по всем клиентам) на этой цели. */
  refs: number
}

interface TargetEntry {
  target: CdpProxyTarget
  /** Настоящий targetId Chromium; null — ещё не резолвлен (debugger недоступен). */
  realId: string | null
  attached: AttachedTarget | null
}

const DEFAULT_CONTEXT_ID = 'piwright-default-context'
const PROTOCOL_VERSION = '1.3'

function isAgentPageCommand(method: string): boolean {
  return method === 'Input.dispatchMouseEvent' || method === 'Runtime.callFunctionOn' || method === 'Page.navigate'
}

function isLoopbackHost(host: string | undefined): boolean {
  if (host === undefined) return false
  const bare = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1'
}

export class CdpProxyService {
  private readonly options: CdpProxyOptions
  /** tabId → entry. */
  private readonly targets = new Map<string, TargetEntry>()
  /** realId (targetId Chromium) → tabId. */
  private readonly realToTab = new Map<string, string>()
  private readonly clients = new Set<ProxyClient>()
  private readonly taps = new Set<(tabId: string, method: string, params: unknown) => void>()
  private readonly agentTaps = new Set<(tabId: string, method: string) => void>()
  private readonly contexts = new Set<string>()
  private server: Server | null = null
  private starting = false
  private port = 0
  private readonly accessToken = randomBytes(32).toString('hex')
  private nextSeq = 1

  constructor(options: CdpProxyOptions) {
    this.options = options
  }

  /** Создать таб из агента (Target.createTarget); null — нельзя. */
  createTab: ((url: string) => string | null) | null = null
  /** Закрыть таб из агента (Target.closeTarget), id — tabId. */
  closeTab: ((id: string) => void) | null = null
  /** Tab view is attached to the window. id is the PiWright tab id. */
  tabIsShown: ((tabId: string) => boolean) | null = null

  get running(): boolean {
    return this.server !== null
  }

  /** `localhost:PORT/<token>` для env-инъекции; null — прокси не поднят. */
  endpoint(): string | null {
    return this.server !== null ? `localhost:${this.port}/${this.accessToken}` : null
  }

  private sameToken(presented: string): boolean {
    const got = Buffer.from(presented)
    const want = Buffer.from(this.accessToken)
    if (got.length !== want.length) return false
    return timingSafeEqual(got, want)
  }

  /** `/<token>/json/version` → `/json/version`; чужой или пустой токен — null. */
  private pathAfterToken(pathname: string): string | null {
    const path = pathname.replace(/\/+$/, '') || '/'
    const slash = path.indexOf('/', 1)
    const segment = slash === -1 ? path.slice(1) : path.slice(1, slash)
    if (!this.sameToken(segment)) return null
    return slash === -1 ? '/' : path.slice(slash)
  }

  start(preferredPort = 0): Promise<boolean> {
    if (this.server !== null || this.starting) return Promise.resolve(true)
    this.starting = true
    return new Promise((resolve) => {
      const server = createServer((req, res) => this.handleHttp(req, res))
      server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket as Socket, head))
      server.on('error', () => {
        this.starting = false
        if (this.server === server) {
          this.server = null
          this.port = 0
        }
        resolve(false)
      })
      const wanted = preferredPort > 0 ? preferredPort : 0
      server.listen(wanted, '127.0.0.1', () => {
        this.port = (server.address() as AddressInfo).port
        this.server = server
        this.starting = false
        resolve(true)
      })
    })
  }

  stop(): void {
    const server = this.server
    if (server === null) return
    this.server = null
    this.starting = false
    this.port = 0
    for (const client of this.clients) client.ws.close()
    this.clients.clear()
    this.detachAll()
    server.close()
  }

  dispose(): void {
    this.stop()
    this.targets.clear()
    this.realToTab.clear()
  }

  /** Синхронизация целей с BrowserService: diff → targetCreated/targetInfoChanged/targetDestroyed.
   *  createTab-колбэк обязан зарегистрировать новую цель через setTargets до возврата. */
  setTargets(next: CdpProxyTarget[]): void {
    const seen = new Set<string>()
    for (const target of next) {
      seen.add(target.id)
      const existing = this.targets.get(target.id)
      if (existing === undefined) {
        const entry: TargetEntry = { target, realId: null, attached: null }
        this.targets.set(target.id, entry)
        void this.admitTarget(entry)
        continue
      }
      const changed = existing.target.getUrl() !== target.getUrl() || existing.target.getTitle() !== target.getTitle()
      existing.target = target
      if (changed) this.broadcastDiscover('Target.targetInfoChanged', { targetInfo: this.targetInfo(existing) })
    }
    for (const id of Array.from(this.targets.keys())) {
      if (seen.has(id)) continue
      const entry = this.targets.get(id)
      this.targets.delete(id)
      if (entry === undefined) continue
      if (entry.realId !== null) this.realToTab.delete(entry.realId)
      this.dropTargetSessions(id)
      this.broadcastDiscover('Target.targetDestroyed', { targetId: this.publicId(entry) })
    }
  }

  private publicId(entry: TargetEntry): string {
    return entry.realId ?? entry.target.id
  }

  /** Регистрация новой цели: резолв настоящего targetId, затем targetCreated + авто-аттач. */
  private async admitTarget(entry: TargetEntry): Promise<void> {
    await this.resolveRealId(entry)
    if (this.targets.get(entry.target.id) !== entry) return
    this.broadcastDiscover('Target.targetCreated', { targetInfo: this.targetInfo(entry) })
    for (const client of this.clients) {
      if (client.autoAttach) await this.autoAttachEntry(client, entry, true)
    }
  }

  /** Настоящий targetId из debugger (Target.getTargetInfo на странице отдаёт свою цель). */
  private async resolveRealId(entry: TargetEntry): Promise<string | null> {
    if (entry.realId !== null) return entry.realId
    const dbg = entry.target.debugger()
    if (dbg === null) return null
    const own = entry.attached === null
    if (own) {
      try {
        dbg.attach()
      } catch {
        return null
      }
    }
    try {
      const info = (await dbg.sendCommand('Target.getTargetInfo', {})) as { targetInfo?: Record<string, unknown> } | undefined
      const id = info?.targetInfo?.['targetId']
      if (typeof id === 'string' && id.length > 0) {
        entry.realId = id
        this.realToTab.set(id, entry.target.id)
      }
    } catch {
      // Target-домен недоступен — цель останется с uuid (playwright к ней не подключится)
    }
    // Do not detach if inspect or a client attached during resolve: that attach is the same debugger.
    if (own && entry.attached === null) {
      try {
        dbg.detach()
      } catch {
        // уже отвязан
      }
    }
    return entry.realId
  }

  private targetInfo(entry: TargetEntry): Record<string, unknown> {
    return {
      targetId: this.publicId(entry),
      type: 'page',
      title: entry.target.getTitle(),
      url: entry.target.getUrl(),
      attached: entry.attached !== null,
      browserContextId: DEFAULT_CONTEXT_ID
    }
  }

  private entryByPublicId(id: string): TargetEntry | null {
    const tabId = this.realToTab.get(id) ?? id
    return this.targets.get(tabId) ?? null
  }

  private broadcastDiscover(method: string, params: unknown): void {
    for (const client of this.clients) {
      if (client.discover) this.sendEvent(client, method, params)
    }
  }

  private async autoAttachEntry(client: ProxyClient, entry: TargetEntry, waitingForDebugger: boolean): Promise<void> {
    const sessionId = this.attachSession(client, entry)
    if (sessionId === null) return
    this.sendEvent(client, 'Target.attachedToTarget', {
      sessionId,
      targetInfo: { ...this.targetInfo(entry), attached: true },
      waitingForDebugger
    })
  }

  private ensureAttached(entry: TargetEntry): CdpDebugger | null {
    if (entry.attached !== null) return entry.attached.debugger
    const debuggerImpl = entry.target.debugger()
    if (debuggerImpl === null) return null
    try {
      debuggerImpl.attach()
    } catch {
      return null
    }
    const attached: AttachedTarget = { debugger: debuggerImpl, refs: 0 }
    debuggerImpl.onMessage((method, params) => this.onDebuggerMessage(entry.target.id, method, params))
    debuggerImpl.onDetach(() => {
      if (entry.attached === attached) entry.attached = null
      this.dropTargetSessions(entry.target.id)
    })
    entry.attached = attached
    return debuggerImpl
  }

  private attachSession(client: ProxyClient, entry: TargetEntry): string | null {
    const debuggerImpl = this.ensureAttached(entry)
    if (debuggerImpl === null) return null
    const sessionId = randomUUID()
    client.sessions.set(sessionId, entry.target.id)
    if (entry.attached !== null) entry.attached.refs += 1
    return sessionId
  }

  private dropTargetSessions(tabId: string): void {
    for (const client of this.clients) {
      for (const [sessionId, id] of Array.from(client.sessions)) {
        if (id !== tabId) continue
        client.sessions.delete(sessionId)
        const entry = this.targets.get(tabId)
        this.sendEvent(client, 'Target.detachedFromTarget', { sessionId, targetId: entry ? this.publicId(entry) : tabId })
      }
    }
    this.releaseTargetRef(tabId)
  }

  private releaseTargetRef(tabId: string): void {
    const entry = this.targets.get(tabId)
    if (entry === undefined || entry.attached === null) return
    entry.attached.refs -= 1
    if (entry.attached.refs <= 0) {
      const debuggerImpl = entry.attached.debugger
      entry.attached = null
      try {
        debuggerImpl.detach()
      } catch {
        // уже отвязан
      }
    }
  }

  private detachAll(): void {
    for (const entry of this.targets.values()) {
      if (entry.attached === null) continue
      const debuggerImpl = entry.attached.debugger
      entry.attached = null
      try {
        debuggerImpl.detach()
      } catch {
        // уже отвязан
      }
    }
  }

  /** Keeps the debugger attached without a client session. Otherwise releaseTargetRef detaches it when agent refs hit zero. */
  hold(tabId: string): boolean {
    const entry = this.targets.get(tabId)
    if (entry === undefined) return false
    const dbg = this.ensureAttached(entry)
    if (dbg === null || entry.attached === null) return false
    entry.attached.refs += 1
    return true
  }

  release(tabId: string): void {
    this.releaseTargetRef(tabId)
  }

  sendCommand(tabId: string, method: string, params?: Record<string, unknown>): Promise<unknown> {
    const dbg = this.targets.get(tabId)?.attached?.debugger
    if (dbg === undefined) return Promise.reject(new Error('Target is not attached'))
    return dbg.sendCommand(method, params)
  }

  onTargetMessage(cb: (tabId: string, method: string, params: unknown) => void): () => void {
    this.taps.add(cb)
    return () => {
      this.taps.delete(cb)
    }
  }

  onAgentCommand(cb: (tabId: string, method: string) => void): () => void {
    this.agentTaps.add(cb)
    return () => {
      this.agentTaps.delete(cb)
    }
  }

  private notifyAgentCommand(tabId: string, method: string): void {
    if (!isAgentPageCommand(method)) return
    for (const tap of this.agentTaps) {
      try {
        tap(tabId, method)
      } catch {
        // Badge listener must not fail the agent's CDP command.
      }
    }
  }

  private onDebuggerMessage(tabId: string, method: string, params: unknown): void {
    for (const tap of this.taps) tap(tabId, method, params)
    for (const client of this.clients) {
      for (const [sessionId, id] of client.sessions) {
        if (id === tabId) this.sendEvent(client, method, params, sessionId)
      }
    }
  }

  private send(client: ProxyClient, payload: Record<string, unknown>): void {
    if (process.env['CDP_PROXY_DEBUG'] === '1') console.error('[cdp-proxy] send', JSON.stringify(payload).slice(0, 160))
    client.ws.send(JSON.stringify(payload))
  }

  private sendEvent(client: ProxyClient, method: string, params: unknown, sessionId?: string): void {
    this.send(client, sessionId === undefined ? { method, params } : { method, params, sessionId })
  }

  private respond(client: ProxyClient, id: unknown, result: unknown, sessionId?: string): void {
    this.send(client, sessionId === undefined ? { id, result } : { id, result, sessionId })
  }

  private respondError(client: ProxyClient, id: unknown, code: number, message: string, sessionId?: string): void {
    this.send(client, sessionId === undefined ? { id, error: { code, message } } : { id, error: { code, message }, sessionId })
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    if (!isLoopbackHost(req.headers.host) || this.server === null) {
      socket.destroy()
      return
    }
    const path = (req.url ?? '').split('?')[0].replace(/\/+$/, '') || '/'
    const prefix = '/devtools/browser/'
    const segment = path.startsWith(prefix) ? path.slice(prefix.length) : ''
    if (!this.sameToken(segment)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      socket.destroy()
      return
    }
    if (head.length > 0) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`
    )
    const client: ProxyClient = { ws: null as unknown as WsConnection, discover: false, autoAttach: false, sessions: new Map() }
    const seq = this.nextSeq++
    client.ws = new WsConnection(
      seq,
      socket,
      (text) => this.onClientText(client, text),
      () => this.onClientClose(client)
    )
    this.clients.add(client)
  }

  private onClientClose(client: ProxyClient): void {
    this.clients.delete(client)
    for (const tabId of new Set(client.sessions.values())) this.releaseTargetRef(tabId)
  }

  private onClientText(client: ProxyClient, text: string): void {
    if (process.env['CDP_PROXY_DEBUG'] === '1') console.error('[cdp-proxy] recv', text.slice(0, 160))
    let message: Record<string, unknown>
    try {
      message = JSON.parse(text) as Record<string, unknown>
    } catch {
      return
    }
    const id = message['id']
    const method = typeof message['method'] === 'string' ? message['method'] : null
    if (method === null || id === undefined) return
    const params = message['params'] !== null && typeof message['params'] === 'object' ? (message['params'] as Record<string, unknown>) : undefined
    const sessionId = typeof message['sessionId'] === 'string' ? message['sessionId'] : null
    if (sessionId !== null) this.handleSessionMessage(client, sessionId, id, method, params)
    else void this.handleBrowserMessage(client, id, method, params)
  }

  private handleSessionMessage(client: ProxyClient, sessionId: string, id: unknown, method: string, params: Record<string, unknown> | undefined): void {
    const tabId = client.sessions.get(sessionId)
    if (tabId === undefined) {
      this.respondError(client, id, -32001, `Session not found: ${sessionId}`, sessionId)
      return
    }
    // Авто-аттач воркеров/OOPIF не поддерживаем: Electron-debugger отвечает отказом,
    // а playwright работает и без дочерних сессий.
    if (method === 'Target.setAutoAttach' || method === 'Target.detachFromTarget') {
      this.respond(client, id, {}, sessionId)
      return
    }
    const entry = this.targets.get(tabId)
    const debuggerImpl = entry?.attached?.debugger
    if (debuggerImpl === undefined || debuggerImpl === null) {
      this.respondError(client, id, -32001, 'Target is not attached', sessionId)
      return
    }
    this.notifyAgentCommand(tabId, method)
    debuggerImpl
      .sendCommand(method, params)
      .then((result) => this.respond(client, id, result ?? {}, sessionId))
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        this.respondError(client, id, -32000, message, sessionId)
      })
  }

  private async handleBrowserMessage(client: ProxyClient, id: unknown, method: string, params: Record<string, unknown> | undefined): Promise<void> {
    switch (method) {
      case 'Browser.getVersion':
        this.respond(client, id, {
          protocolVersion: PROTOCOL_VERSION,
          product: this.options.product,
          revision: '@piwright',
          userAgent: this.options.userAgent,
          jsVersion: this.options.jsVersion
        })
        return
      // Агент не владеет браузером: загрузки/окно/закрытие — синтетические ответы.
      case 'Browser.setDownloadBehavior':
      case 'Browser.close':
      case 'Browser.crash':
        this.respond(client, id, {})
        return
      case 'Browser.getWindowForTarget':
        this.respond(client, id, { windowId: 1, bounds: { left: 0, top: 0, width: 1280, height: 720 } })
        return
      case 'Target.setDiscoverTargets': {
        client.discover = params?.['discover'] === true
        this.respond(client, id, {})
        if (client.discover) {
          for (const entry of this.targets.values()) {
            this.sendEvent(client, 'Target.targetCreated', { targetInfo: this.targetInfo(entry) })
          }
        }
        return
      }
      case 'Target.getTargetInfo': {
        const requested = typeof params?.['targetId'] === 'string' ? params['targetId'] : null
        const entry = requested !== null ? this.entryByPublicId(requested) : (this.targets.values().next().value ?? null)
        this.respond(client, id, { targetInfo: entry !== null ? this.targetInfo(entry) : null })
        return
      }
      case 'Target.getTargets':
        this.respond(client, id, { targetInfos: [...this.targets.values()].map((e) => this.targetInfo(e)) })
        return
      case 'Target.getBrowserContexts':
        this.respond(client, id, { browserContextIds: [...this.contexts] })
        return
      case 'Target.createBrowserContext':
        this.respond(client, id, { browserContextId: `piwright-ctx-${randomUUID()}` })
        return
      case 'Target.disposeBrowserContext': {
        const contextId = params?.['browserContextId']
        if (typeof contextId === 'string') this.contexts.delete(contextId)
        this.respond(client, id, {})
        return
      }
      case 'Target.createTarget': {
        if (this.createTab === null) {
          this.respondError(client, id, -32000, 'Tab creation is not available')
          return
        }
        const url = typeof params?.['url'] === 'string' && params['url'].length > 0 ? params['url'] : 'about:blank'
        const contextId = typeof params?.['browserContextId'] === 'string' ? params['browserContextId'] : null
        if (contextId !== null && contextId !== DEFAULT_CONTEXT_ID) this.contexts.add(contextId)
        // Колбэк синхронно регистрирует цель (setTargets → admitTarget); ответ ждёт резолв
        // настоящего targetId — playwright сразу ищет страницу по targetId (doCreateNewPage),
        // а attachedToTarget уходит из admitTarget раньше этого ответа.
        const tabId = this.createTab(url)
        const entry = tabId !== null ? (this.targets.get(tabId) ?? null) : null
        if (entry === null) {
          this.respondError(client, id, -32000, 'Could not create a tab')
          return
        }
        const realId = await this.resolveRealId(entry)
        if (realId === null || this.targets.get(entry.target.id) !== entry) {
          this.respondError(client, id, -32000, 'Could not create a tab')
          return
        }
        this.respond(client, id, { targetId: realId })
        return
      }
      case 'Target.closeTarget': {
        const targetId = params?.['targetId']
        if (typeof targetId === 'string' && this.closeTab !== null) {
          this.closeTab(this.realToTab.get(targetId) ?? targetId)
        }
        this.respond(client, id, {})
        return
      }
      case 'Target.attachToTarget': {
        const targetId = typeof params?.['targetId'] === 'string' ? params['targetId'] : null
        const entry = targetId !== null ? this.entryByPublicId(targetId) : null
        if (entry === null || params?.['flatten'] !== true) {
          this.respondError(client, id, -32000, 'Target not found or flatten is not supported')
          return
        }
        const sessionId = this.attachSession(client, entry)
        if (sessionId === null) {
          this.respondError(client, id, -32000, 'Target cannot be attached')
          return
        }
        this.sendEvent(client, 'Target.attachedToTarget', {
          sessionId,
          targetInfo: { ...this.targetInfo(entry), attached: true },
          waitingForDebugger: false
        })
        this.respond(client, id, { sessionId })
        return
      }
      case 'Target.setAutoAttach': {
        client.autoAttach = params?.['autoAttach'] === true
        const waiting = params?.['waitForDebuggerOnStart'] === true
        this.respond(client, id, {})
        if (client.autoAttach) {
          for (const entry of this.targets.values()) {
            await this.autoAttachEntry(client, entry, waiting)
          }
        }
        return
      }
      case 'Target.detachFromTarget': {
        const sessionId = typeof params?.['sessionId'] === 'string' ? params['sessionId'] : null
        if (sessionId !== null) {
          const tabId = client.sessions.get(sessionId)
          client.sessions.delete(sessionId)
          if (tabId !== undefined) this.releaseTargetRef(tabId)
        }
        this.respond(client, id, {})
        return
      }
      case 'Storage.getCookies':
        this.respond(client, id, { cookies: [] })
        return
      case 'Storage.setCookies':
      case 'Storage.clearCookies':
        this.respond(client, id, {})
        return
      default:
        this.respondError(client, id, -32601, `Method not supported: ${method}`)
    }
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403).end()
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    // playwright (urlToWSEndpoint) дописывает `/json/version/` к пути эндпоинта — токен живёт префиксом.
    const path = this.pathAfterToken(url.pathname)
    if (path === null) {
      res.writeHead(403).end()
      return
    }
    const json = (payload: unknown, status = 200): void => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(payload))
    }
    if (path === '/json/version') {
      json({
        Browser: `PiWright/${this.options.appVersion}`,
        'Protocol-Version': PROTOCOL_VERSION,
        'User-Agent': this.options.userAgent,
        'V8-Version': this.options.jsVersion,
        'WebKit-Version': '537.36',
        webSocketDebuggerUrl: `ws://localhost:${this.port}/devtools/browser/${this.accessToken}`
      })
      return
    }
    if (path === '/json' || path === '/json/list') {
      json([...this.targets.values()].map((e) => this.pageEntry(e)))
      return
    }
    if (path === '/json/new' && this.createTab !== null) {
      const target = req.method === 'PUT' || req.method === 'GET' ? url.searchParams.get('url') : null
      const tabId = target !== null ? this.createTab(target) : null
      const entry = tabId !== null ? (this.targets.get(tabId) ?? null) : null
      if (entry === null) {
        json({ error: 'Could not create a tab' }, 500)
        return
      }
      json(this.pageEntry(entry))
      return
    }
    const closeMatch = path.match(/^\/json\/close\/(.+)$/)
    if (closeMatch !== null && this.closeTab !== null) {
      this.closeTab(this.realToTab.get(closeMatch[1]) ?? closeMatch[1])
      json('Target is closing')
      return
    }
    const activateMatch = path.match(/^\/json\/activate\/(.+)$/)
    if (activateMatch !== null) {
      json('Target activated')
      return
    }
    res.writeHead(404).end()
  }

  private pageEntry(entry: TargetEntry): Record<string, unknown> {
    const id = this.publicId(entry)
    return {
      description: '',
      devtoolsFrontendUrl: `devtools://devtools/bundled/inspector.html?ws=localhost:${this.port}/devtools/page/${id}`,
      id,
      title: entry.target.getTitle(),
      type: 'page',
      url: entry.target.getUrl(),
      webSocketDebuggerUrl: `ws://localhost:${this.port}/devtools/page/${id}`,
      piwrightActive: this.tabIsShown?.(entry.target.id) === true
    }
  }
}
