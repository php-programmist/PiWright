import { describe, expect, it } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import { chromium } from 'playwright-core'
import { CdpConnection } from '../resources/browser/lib/cdp'
import { CdpProxyService, type CdpDebugger, type CdpProxyTarget } from '../src/main/browser/cdp-proxy'

class FakePageDebugger implements CdpDebugger {
  private listeners: ((method: string, params: unknown) => void)[] = []
  private detachListeners: (() => void)[] = []
  attached = 0
  detached = 0
  url: string
  commands: { method: string; params: Record<string, unknown> | undefined }[] = []

  constructor(
    url = 'about:blank',
    /** В Chromium id главного фрейма равен targetId — playwright на этом инварианте основывается. */
    private readonly frameId = 'f1'
  ) {
    this.url = url
  }

  attach(): void {
    this.attached += 1
  }

  detach(): void {
    this.detached += 1
  }

  onMessage(cb: (method: string, params: unknown) => void): void {
    this.listeners.push(cb)
  }

  onDetach(cb: () => void): void {
    this.detachListeners.push(cb)
  }

  emit(method: string, params: unknown): void {
    for (const listener of this.listeners) listener(method, params)
  }

  emitDetach(): void {
    for (const listener of this.detachListeners) listener()
  }

  async sendCommand(method: string, params: Record<string, unknown> | undefined): Promise<unknown> {
    this.commands.push({ method, params })
    switch (method) {
      case 'Page.navigate': {
        const url = String(params?.['url'] ?? 'about:blank')
        this.url = url
        // Макротаск: ответ Page.navigate должен дойти до клиента раньше событий —
        // playwright ставит барьер 'load' только после ответа. Жизненный цикл — через
        // Page.lifecycleEvent (его слушает chromium-сессия playwright 1.66).
        setTimeout(() => {
          this.emit('Page.frameNavigated', { frame: { id: this.frameId, loaderId: 'l1', url } })
          this.emit('Page.lifecycleEvent', { frameId: this.frameId, name: 'DOMContentLoaded', timestamp: 1 })
          this.emit('Page.lifecycleEvent', { frameId: this.frameId, name: 'load', timestamp: 2 })
          this.emit('Page.loadEventFired', { frameId: this.frameId, timestamp: 2 })
        }, 0)
        return { frameId: this.frameId, loaderId: 'l1' }
      }
      case 'Page.getFrameTree':
      case 'Page.getResourceTree':
        return {
          frameTree: { frame: { id: this.frameId, loaderId: 'l1', url: this.url, mimeType: 'text/html' }, childFrames: [] }
        }
      case 'Target.getTargetInfo':
        // Инвариант Chromium: id главного фрейма == targetId.
        return { targetInfo: { targetId: this.frameId } }
      case 'Page.addScriptToEvaluateOnNewDocument':
        return { identifier: 's1' }
      case 'Runtime.enable':
        // playwright мапит console-события на execution context — регистрируем дефолтный.
        setTimeout(() => {
          this.emit('Runtime.executionContextCreated', {
            context: { id: 1, name: '', origin: this.url, auxData: { frameId: this.frameId, isDefault: true } }
          })
        }, 0)
        return {}
      case 'Runtime.evaluate':
        return { result: { type: 'string', value: 'ok' } }
      default:
        return {}
    }
  }
}

interface FakeTab {
  id: string
  debugger: FakePageDebugger
}

function fakeTarget(tab: FakeTab): CdpProxyTarget {
  return {
    id: tab.id,
    getUrl: () => tab.debugger.url,
    getTitle: () => `Title of ${tab.id}`,
    debugger: () => tab.debugger
  }
}

function harness(initialUrls: string[] = ['https://example.com/start']) {
  const tabs: FakeTab[] = initialUrls.map((url, index) => ({ id: `target-${index}`, debugger: new FakePageDebugger(url, `target-${index}`) }))
  const proxy = new CdpProxyService({
    appVersion: '0.8.1',
    product: 'Chrome/142.0.0.0',
    userAgent: 'Mozilla/5.0 PiWright/0.8.1 Chrome/142.0.0.0',
    jsVersion: 'V8/13.4'
  })
  let counter = tabs.length
  proxy.createTab = (url) => {
    const id = `target-${counter}`
    const tab: FakeTab = { id, debugger: new FakePageDebugger(url, id) }
    counter += 1
    tabs.push(tab)
    proxy.setTargets(tabs.map(fakeTarget))
    return tab.id
  }
  proxy.closeTab = (id) => {
    const index = tabs.findIndex((t) => t.id === id)
    if (index < 0) return
    tabs.splice(index, 1)
    proxy.setTargets(tabs.map(fakeTarget))
  }
  proxy.setTargets(tabs.map(fakeTarget))
  return { proxy, tabs }
}

async function startProxy(initialUrls?: string[]): Promise<{ proxy: CdpProxyService; tabs: FakeTab[]; port: number; endpoint: string }> {
  const { proxy, tabs } = harness(initialUrls)
  const started = await proxy.start()
  expect(started).toBe(true)
  const endpoint = proxy.endpoint()
  expect(endpoint).not.toBeNull()
  return { proxy, tabs, port: Number(new URL(`http://${endpoint}`).port), endpoint: endpoint! }
}

function tokenOf(endpoint: string): string {
  return new URL(`http://${endpoint}`).pathname.replace(/^\//, '')
}

function rawStatus(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })
}

function upgradeStatus(port: number, path: string, host = `localhost:${port}`): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
      )
    })
    let data = ''
    let settled = false
    const finish = (line: string): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(line)
    }
    socket.setTimeout(2000, () => finish(data.split('\r\n')[0] ?? ''))
    socket.on('data', (chunk: Buffer) => {
      data += chunk.toString('latin1')
      if (data.includes('\r\n')) finish(data.split('\r\n')[0] ?? '')
    })
    socket.on('error', (err: Error) => {
      if (data.length > 0) finish(data.split('\r\n')[0] ?? '')
      else reject(err)
    })
    socket.on('close', () => finish(data.split('\r\n')[0] ?? ''))
  })
}

describe('CdpProxyService HTTP endpoints', () => {
  it('serves /json/version with a webSocketDebuggerUrl', async () => {
    const { proxy, port, endpoint } = await startProxy()
    const res = await fetch(`http://${endpoint}/json/version`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body['Browser']).toBe('PiWright/0.8.1')
    expect(body['Protocol-Version']).toBe('1.3')
    expect(body['webSocketDebuggerUrl']).toBe(`ws://localhost:${port}/devtools/browser/${tokenOf(endpoint)}`)
    proxy.dispose()
  })

  it('serves /json/list with page targets', async () => {
    const { proxy, endpoint } = await startProxy(['https://a.example/', 'https://b.example/'])
    const res = await fetch(`http://${endpoint}/json/list`)
    const list = (await res.json()) as Array<Record<string, unknown>>
    expect(list).toHaveLength(2)
    expect(list[0]['type']).toBe('page')
    expect(list[0]['url']).toBe('https://a.example/')
    expect(list[0]['title']).toBe('Title of target-0')
    expect(String(list[0]['webSocketDebuggerUrl'])).toContain('/devtools/page/target-0')
    proxy.dispose()
  })

  it('rejects non-loopback Host headers (DNS rebinding guard)', async () => {
    const { proxy, port, endpoint } = await startProxy()
    // undici fetch перезаписывает Host — проверяем raw-запросом. Токен в пути верный:
    // 403 здесь от Host, не от token-guard.
    const status = await rawStatus(port, `${new URL(`http://${endpoint}`).pathname}/json/version`, { Host: 'evil.example:1337' })
    expect(status).toBe(403)
    proxy.dispose()
  })

  it('rejects /json endpoints without the token', async () => {
    const { proxy, tabs, port } = await startProxy()
    expect(await rawStatus(port, '/json/version', { Host: `localhost:${port}` })).toBe(403)
    expect(await rawStatus(port, '/json/list', { Host: `localhost:${port}` })).toBe(403)
    expect(await rawStatus(port, '/json/new?url=https://new.example/', { Host: `localhost:${port}` })).toBe(403)
    expect(await rawStatus(port, '/json/close/target-0', { Host: `localhost:${port}` })).toBe(403)
    expect(await rawStatus(port, `/${'ab'.repeat(32)}/json/version`, { Host: `localhost:${port}` })).toBe(403)
    expect(tabs).toHaveLength(1)
    proxy.dispose()
  })

  it('rejects a websocket upgrade without the token and accepts it with the token', async () => {
    const { proxy, port, endpoint } = await startProxy()
    expect(await upgradeStatus(port, '/devtools/browser/nope')).toBe('HTTP/1.1 403 Forbidden')
    expect(await upgradeStatus(port, '/devtools/browser/')).toBe('HTTP/1.1 403 Forbidden')
    expect(await upgradeStatus(port, `/devtools/browser/${tokenOf(endpoint)}`)).toBe('HTTP/1.1 101 Switching Protocols')
    proxy.dispose()
  })

  it('mints a different token for each proxy', async () => {
    const first = await startProxy()
    const second = await startProxy()
    expect(tokenOf(first.endpoint)).toMatch(/^[0-9a-f]{64}$/)
    expect(tokenOf(second.endpoint)).toMatch(/^[0-9a-f]{64}$/)
    expect(tokenOf(first.endpoint)).not.toBe(tokenOf(second.endpoint))
    first.proxy.dispose()
    second.proxy.dispose()
  })

  it('creates and closes tabs over /json/new and /json/close', async () => {
    const { proxy, tabs, endpoint } = await startProxy()
    const res = await fetch(`http://${endpoint}/json/new?url=https://new.example/`)
    expect(res.status).toBe(200)
    const entry = (await res.json()) as Record<string, unknown>
    expect(tabs).toHaveLength(2)
    expect(entry['id']).toBe(tabs[1].id)
    expect(tabs[1].debugger.url).toBe('https://new.example/')
    const close = await fetch(`http://${endpoint}/json/close/${tabs[1].id}`)
    expect(close.status).toBe(200)
    expect(tabs).toHaveLength(1)
    proxy.dispose()
  })
})

describe('CdpProxyService over playwright-core connectOverCDP', () => {
  it('connects, sees the existing page and navigates it', { timeout: 30_000 }, async () => {
    const { proxy, tabs, endpoint } = await startProxy()
    const browser = await chromium.connectOverCDP(`http://${endpoint}`)
    const context = browser.contexts()[0]
    expect(context).toBeDefined()
    const pages = context.pages()
    expect(pages).toHaveLength(1)
    const page = pages[0]
    await page.goto('https://example.com/other')
    expect(page.url()).toBe('https://example.com/other')
    // attach #1 — резолв настоящего targetId, #2 — сессия playwright.
    expect(tabs[0].debugger.attached).toBeGreaterThanOrEqual(1)
    expect(tabs[0].debugger.commands.some((c) => c.method === 'Page.navigate' && c.params?.['url'] === 'https://example.com/other')).toBe(true)
    await browser.close()
    // Browser.close синтетический: прокси и цели живут.
    expect(proxy.running).toBe(true)
    expect(tabs[0].debugger.detached).toBeGreaterThanOrEqual(1)
    proxy.dispose()
  })

  it('creates a page through Target.createTarget and navigates it', { timeout: 30_000 }, async () => {
    const { proxy, tabs, endpoint } = await startProxy()
    const browser = await chromium.connectOverCDP(`http://${endpoint}`)
    const context = browser.contexts()[0]
    const page = await context.newPage()
    expect(tabs).toHaveLength(2)
    await page.goto('https://created.example/page')
    expect(page.url()).toBe('https://created.example/page')
    await browser.close()
    proxy.dispose()
  })

  it('forwards debugger events to the client session', { timeout: 30_000 }, async () => {
    const { proxy, tabs, endpoint } = await startProxy()
    const browser = await chromium.connectOverCDP(`http://${endpoint}`)
    const page = browser.contexts()[0].pages()[0]
    const messages: string[] = []
    page.on('console', (message) => messages.push(message.text()))
    tabs[0].debugger.emit('Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ type: 'string', value: 'hello-from-page' }],
      executionContextId: 1,
      timestamp: 1
    })
    await expect
      .poll(() => messages, { timeout: 5000 })
      .toContain('hello-from-page')
    await browser.close()
    proxy.dispose()
  })

  it('notifies the client when a tab closes and detaches its debugger', { timeout: 30_000 }, async () => {
    const { proxy, tabs, endpoint } = await startProxy(['https://a.example/', 'https://b.example/'])
    const browser = await chromium.connectOverCDP(`http://${endpoint}`)
    const context = browser.contexts()[0]
    expect(context.pages()).toHaveLength(2)
    const closed = new Promise<string>((resolve) => context.pages()[1].on('close', () => resolve('closed')))
    const closedDebugger = tabs[1].debugger
    proxy.closeTab!(tabs[1].id)
    await expect(closed, 'second page should fire close').resolves.toBe('closed')
    expect(closedDebugger.detached).toBe(1)
    expect(context.pages()).toHaveLength(1)
    await browser.close()
    proxy.dispose()
  })

  it('holds a target debugger without a client session', async () => {
    const { proxy, tabs } = harness()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(proxy.hold('missing')).toBe(false)
    expect(proxy.hold('target-0')).toBe(true)
    const seen: Array<[string, string]> = []
    const off = proxy.onTargetMessage((id, method) => seen.push([id, method]))
    tabs[0]!.debugger.emit('Overlay.inspectNodeRequested', { backendNodeId: 3 })
    expect(seen).toEqual([['target-0', 'Overlay.inspectNodeRequested']])
    await proxy.sendCommand('target-0', 'Overlay.setInspectMode', { mode: 'searchForNode' })
    expect(tabs[0]!.debugger.commands.at(-1)).toEqual({ method: 'Overlay.setInspectMode', params: { mode: 'searchForNode' } })
    const detached = tabs[0]!.debugger.detached
    proxy.release('target-0')
    expect(tabs[0]!.debugger.detached).toBe(detached + 1)
    await expect(proxy.sendCommand('target-0', 'DOM.enable', {})).rejects.toThrow('Target is not attached')
    off()
    proxy.dispose()
  })

  it('notifies agent page commands without delaying sendCommand', async () => {
    const { proxy, tabs, endpoint } = await startProxy(['https://example.com/', 'https://other.test/'])
    await expect.poll(() => tabs[1]!.debugger.commands.some((c) => c.method === 'Target.getTargetInfo')).toBe(true)
    const seen: Array<[string, string]> = []
    const gaps: number[] = []
    let tapAt = 0
    proxy.onAgentCommand((tabId, method) => {
      tapAt = performance.now()
      seen.push([tabId, method])
    })
    const dbg = tabs[0]!.debugger
    const orig = dbg.sendCommand.bind(dbg)
    dbg.sendCommand = (method, params) => {
      if (method === 'Input.dispatchMouseEvent') gaps.push(performance.now() - tapAt)
      return orig(method, params)
    }
    const conn = await CdpConnection.connect(endpoint)
    const attached = await conn.send('Target.attachToTarget', { targetId: 'target-0', flatten: true })
    const sessionId = String(attached['sessionId'])
    const mouse = { type: 'mousePressed', x: 1, y: 1, button: 'left', clickCount: 1 }
    for (let i = 0; i < 30; i++) await conn.send('Input.dispatchMouseEvent', mouse, sessionId)
    await conn.send('Runtime.callFunctionOn', { objectId: 'obj-1', functionDeclaration: 'function () { return true }' }, sessionId)
    await conn.send('Page.navigate', { url: 'https://example.com/next' }, sessionId)
    await conn.send('DOM.getContentQuads', { backendNodeId: 1 }, sessionId)
    const background = await conn.send('Target.attachToTarget', { targetId: 'target-1', flatten: true })
    await conn.send('Runtime.callFunctionOn', { objectId: 'obj-2', functionDeclaration: 'function () { return true }' }, String(background['sessionId']))
    expect(seen.filter(([, method]) => method === 'Input.dispatchMouseEvent')).toHaveLength(30)
    expect(seen).toContainEqual(['target-0', 'Runtime.callFunctionOn'])
    expect(seen).toContainEqual(['target-0', 'Page.navigate'])
    expect(seen).toContainEqual(['target-1', 'Runtime.callFunctionOn'])
    expect(seen.some(([, method]) => method === 'DOM.getContentQuads')).toBe(false)
    const avg = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length
    expect(avg).toBeLessThan(1)
    expect(Math.max(...gaps)).toBeLessThan(5)
    conn.close()
    proxy.dispose()
  })

  it('keeps the CDP command when the agent-activity listener throws', async () => {
    const { proxy, tabs, endpoint } = await startProxy(['https://example.com/'])
    await expect.poll(() => tabs[0]!.debugger.commands.some((c) => c.method === 'Target.getTargetInfo')).toBe(true)
    proxy.onAgentCommand(() => {
      throw new Error('badge failed')
    })
    const conn = await CdpConnection.connect(endpoint)
    const attached = await conn.send('Target.attachToTarget', { targetId: 'target-0', flatten: true })
    await expect(
      conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 1, y: 1, button: 'left', clickCount: 1 }, String(attached['sessionId']))
    ).resolves.toEqual({})
    expect(tabs[0]!.debugger.commands.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(true)
    conn.close()
    proxy.dispose()
  })

  it('stops serving after dispose', async () => {
    const { proxy, port } = await startProxy()
    proxy.dispose()
    expect(proxy.running).toBe(false)
    expect(proxy.endpoint()).toBeNull()
    await expect(fetch(`http://localhost:${port}/json/version`)).rejects.toThrow()
  })
})
