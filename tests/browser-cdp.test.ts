import { describe, expect, it, vi } from 'vitest'
import { BrowserService } from '../src/main/browser/browser-service'
import type { BrowserEvents, BrowserWindowLike, WebContentsViewLike } from '../src/main/browser/browser-service'
import { createBrowserCdp, debuggerAdapter } from '../src/main/browser/browser-cdp'
import type { BrowserRect, BrowserTabEvent } from '../src/shared/ipc-contracts'

type Listener = (...args: unknown[]) => void

class FakeDebugger {
  listeners: ((...args: unknown[]) => void)[] = []
  commands: { method: string; params: Record<string, unknown> | undefined }[] = []
  attached = 0
  detached = 0
  isAttachedFlag = false

  attach(): void {
    this.attached += 1
    this.isAttachedFlag = true
  }

  isAttached(): boolean {
    return this.isAttachedFlag
  }

  detach(): void {
    this.detached += 1
    this.isAttachedFlag = false
  }

  async sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.commands.push({ method, params })
    return { method, ok: true }
  }

  on(_event: string, listener: Listener): void {
    this.listeners.push(listener)
  }

  emitMessage(method: string, params: unknown): void {
    for (const listener of this.listeners) listener({}, method, params)
  }
}

class FakeWebContents {
  url = ''
  title = ''
  debugger = new FakeDebugger()
  private listeners = new Map<string, Listener[]>()

  loadURL(url: string): Promise<void> {
    this.url = url
    return Promise.resolve()
  }

  getURL(): string {
    return this.url
  }

  getTitle(): string {
    return this.title
  }

  goBack(): void {}
  goForward(): void {}
  reload(): void {}
  stop(): void {}
  close(): void {}
  isLoading(): boolean {
    return false
  }

  navigationHistory = { canGoBack: (): boolean => false, canGoForward: (): boolean => false }
  muted = false
  zoomLevel = 0
  devToolsTarget: unknown = null
  devToolsMode: string | null = null
  devToolsClosed = false
  setAudioMuted(muted: boolean): void {
    this.muted = muted
  }
  getZoomLevel(): number {
    return this.zoomLevel
  }
  setZoomLevel(level: number): void {
    this.zoomLevel = level
  }
  setDevToolsWebContents(devTools: unknown): void {
    this.devToolsTarget = devTools
  }
  openDevTools(options: { mode: 'detach' }): void {
    this.devToolsMode = options.mode
  }
  closeDevTools(): void {
    this.devToolsClosed = true
  }
  openHandler: ((details: { url: string }) => { action: 'deny' | 'allow' }) | null = null
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void {
    this.openHandler = handler
  }
  on(event: string, listener: Listener): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
  }

  removeAllListeners(): void {
    this.listeners.clear()
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args)
  }
}

class FakeView implements WebContentsViewLike {
  webContents = new FakeWebContents()
  bounds: BrowserRect | null = null
  constructor(public partition: string) {}
  setBounds(rect: BrowserRect): void {
    this.bounds = rect
  }
}

class FakeWindow implements BrowserWindowLike {
  contentView = {
    addChildView: (): void => {},
    removeChildView: (): void => {}
  }
}

function harness() {
  const events: Array<{ id: string; event: BrowserTabEvent }> = []
  const views: FakeView[] = []
  let cdp: ReturnType<typeof createBrowserCdp> | null = null
  const sink: BrowserEvents = {
    onTabEvent: (id, event) => {
      events.push({ id, event })
      cdp?.onTabEvent(id, event)
    }
  }
  const service = new BrowserService(sink, () => new FakeWindow(), (partition) => {
    const view = new FakeView(partition)
    views.push(view)
    return view
  })
  cdp = createBrowserCdp(service, {
    appVersion: '0.8.1',
    product: 'Chrome/142.0.0.0',
    userAgent: 'Mozilla/5.0 PiWright',
    jsVersion: 'V8/13.4'
  })
  return { service, cdp, views, events }
}

describe('debuggerAdapter', () => {
  it('rejects non-objects and incomplete shapes', () => {
    expect(debuggerAdapter(null)).toBeNull()
    expect(debuggerAdapter('x')).toBeNull()
    expect(debuggerAdapter({ attach: () => {} })).toBeNull()
    expect(debuggerAdapter({ attach: () => {}, detach: () => {}, sendCommand: () => {} })).toBeNull()
  })

  it('wraps a raw debugger and guards double attach', async () => {
    const raw = new FakeDebugger()
    const adapter = debuggerAdapter(raw)
    expect(adapter).not.toBeNull()
    adapter!.attach()
    adapter!.attach()
    expect(raw.attached).toBe(1)
    adapter!.detach()
    expect(raw.detached).toBe(1)
    const result = await adapter!.sendCommand('Page.enable', undefined)
    expect(result).toEqual({ method: 'Page.enable', ok: true })
  })
})

describe('createBrowserCdp', () => {
  it('endpoint is null while disabled, non-null while enabled even without tabs', async () => {
    const { service, cdp } = harness()
    await cdp.applyEnabled(false)
    service.create('https://example.com')
    expect(cdp.endpoint()).toBeNull()
    await cdp.applyEnabled(true)
    expect(cdp.endpoint()).not.toBeNull()
    cdp.dispose()
  })

  it('exposes tabs as CDP targets with live url/title', async () => {
    const { service, cdp, views } = harness()
    await cdp.applyEnabled(true)
    const tab = service.create('https://example.com')!
    await vi.waitFor(() => expect(cdp.endpoint()).not.toBeNull())
    const endpoint = cdp.endpoint()!
    const port = Number(endpoint.split(':')[1])
    const res = await fetch(`http://localhost:${port}/json/list`)
    const list = (await res.json()) as Array<Record<string, unknown>>
    expect(list).toHaveLength(1)
    expect(list[0]['id']).toBe(tab.id)
    expect(list[0]['url']).toBe('https://example.com')
    expect(list[0]['piwrightActive']).toBe(false)
    expect(service.activate(tab.id)).toBe(true)
    const shown = (await (await fetch(`http://localhost:${port}/json/list`)).json()) as Array<Record<string, unknown>>
    expect(shown[0]['piwrightActive']).toBe(true)
    views[0].webContents.url = 'https://example.com/other'
    views[0].webContents.title = 'Other'
    const res2 = await fetch(`http://localhost:${port}/json/list`)
    const list2 = (await res2.json()) as Array<Record<string, unknown>>
    expect(list2[0]['url']).toBe('https://example.com/other')
    expect(list2[0]['title']).toBe('Other')
    cdp.dispose()
  })

  it('proxy survives closing the last tab (agent may create tabs via /json/new)', async () => {
    const { service, cdp } = harness()
    await cdp.applyEnabled(true)
    const tab = service.create('https://example.com')!
    await vi.waitFor(() => expect(cdp.endpoint()).not.toBeNull())
    service.close(tab.id)
    expect(cdp.endpoint()).not.toBeNull()
    const port = Number(cdp.endpoint()!.split(':')[1])
    const list = (await (await fetch(`http://localhost:${port}/json/list`)).json()) as unknown[]
    expect(list).toHaveLength(0)
    cdp.dispose()
  })

  it('createTab callback creates a real tab', async () => {
    const { service, cdp, views } = harness()
    await cdp.applyEnabled(true)
    service.create('https://example.com')
    await vi.waitFor(() => expect(cdp.endpoint()).not.toBeNull())
    const port = Number(cdp.endpoint()!.split(':')[1])
    const res = await fetch(`http://localhost:${port}/json/new?url=https://created.example/`)
    expect(res.status).toBe(200)
    expect(views).toHaveLength(2)
    expect(views[1].webContents.url).toBe('https://created.example/')
    cdp.dispose()
  })
})
