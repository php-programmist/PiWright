import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserService } from '../src/main/browser/browser-service'
import { BrowserHistoryStore } from '../src/main/browser/browser-history'
import { BrowserZoomStore } from '../src/main/browser/browser-zoom'
import type { BrowserEvents, BrowserWindowLike, WebContentsViewLike } from '../src/main/browser/browser-service'
import type { BrowserRect, BrowserTabEvent } from '../src/shared/ipc-contracts'

type Listener = (...args: unknown[]) => void

class FakeWebContents {
  url = ''
  title = ''
  loading = false
  closed = false
  canBack = false
  canFwd = false
  private listeners = new Map<string, Listener[]>()
  openHandler: ((details: { url: string }) => { action: 'deny' | 'allow' }) | null = null

  navigationHistory = {
    canGoBack: (): boolean => this.canBack,
    canGoForward: (): boolean => this.canFwd
  }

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

  goBack(): void {
    this.canBack = true
  }

  goForward(): void {
    this.canFwd = true
  }

  reload(): void {}

  stop(): void {}

  close(): void {
    this.closed = true
  }

  isLoading(): boolean {
    return this.loading
  }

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
  partition: string

  constructor(partition: string) {
    this.partition = partition
  }

  setBounds(rect: BrowserRect): void {
    this.bounds = rect
  }
}

class FakeWindow implements BrowserWindowLike {
  added: WebContentsViewLike[] = []
  removed: WebContentsViewLike[] = []
  contentView = {
    addChildView: (view: WebContentsViewLike): void => {
      this.added.push(view)
    },
    removeChildView: (view: WebContentsViewLike): void => {
      this.removed.push(view)
    }
  }
}

function harness(opts: { withWindow?: boolean } = {}) {
  const win = new FakeWindow()
  const events: Array<{ id: string; event: BrowserTabEvent }> = []
  const views: FakeView[] = []
  const sink: BrowserEvents = {
    onTabEvent: (id, event) => events.push({ id, event })
  }
  const history = new BrowserHistoryStore(mkdtempSync(join(tmpdir(), 'piwright-browser-service-')))
  const zoom = new BrowserZoomStore(join(tmpdir(), `piwright-browser-zoom-${Math.random().toString(36).slice(2)}.json`))
  const service = new BrowserService(
    sink,
    opts.withWindow === false ? () => null : () => win,
    (partition) => {
      const view = new FakeView(partition)
      views.push(view)
      return view
    },
    history,
    zoom
  )
  return { service, win, events, views, history, zoom }
}

describe('BrowserService', () => {
  it('create without a window returns null (headless)', () => {
    const { service } = harness({ withWindow: false })
    expect(service.create('https://example.com')).toBeNull()
    expect(service.list()).toEqual([])
  })

  it('create builds a view on the default partition and emits created', () => {
    const { service, views, events } = harness()
    const tab = service.create('https://example.com')
    expect(tab).not.toBeNull()
    expect(tab?.url).toBe('https://example.com')
    expect(tab?.loading).toBe(true)
    expect(views).toHaveLength(1)
    expect(views[0].partition).toBe('persist:browser-default')
    expect(views[0].webContents.url).toBe('https://example.com')
    expect(events).toEqual([{ id: tab?.id, event: { type: 'created', tab } }])
  })

  it('create honors a custom profile partition', () => {
    const { service, views } = harness()
    service.create('https://example.com', 'work')
    expect(views[0].partition).toBe('persist:browser-work')
  })

  it('create returns null when the factory cannot build a view', () => {
    const win = new FakeWindow()
    const service = new BrowserService({ onTabEvent: () => {} }, () => win, () => null)
    expect(service.create('https://example.com')).toBeNull()
  })

  it('navigation events update the snapshot and emit navigated', () => {
    const { service, views, events } = harness()
    const tab = service.create('https://example.com')!
    const wc = views[0].webContents
    wc.canBack = true
    wc.emit('did-navigate', {}, 'https://example.com/page')
    expect(events[1].event).toEqual({ type: 'navigated', url: 'https://example.com/page', canGoBack: true, canGoForward: false })
    expect(service.list()[0].url).toBe('https://example.com/page')
    expect(tab.id).toBe(events[0].id)
  })

  it('in-page navigation on subframes is ignored, main frame is reported', () => {
    const { service, views, events } = harness()
    service.create('https://example.com')
    const wc = views[0].webContents
    wc.emit('did-navigate-in-page', {}, 'https://example.com/frame', false)
    expect(events).toHaveLength(1)
    wc.emit('did-navigate-in-page', {}, 'https://example.com/hash', true)
    expect(events[1].event).toMatchObject({ type: 'navigated', url: 'https://example.com/hash' })
  })

  it('title, favicon and audio events update the snapshot', () => {
    const { service, views, events } = harness()
    service.create('https://example.com')
    const wc = views[0].webContents
    wc.emit('page-title-updated', {}, 'Example')
    wc.emit('page-favicon-updated', {}, ['https://example.com/a.png', 'https://example.com/b.png'])
    wc.emit('audio-state-changed', {}, true, false)
    expect(events.slice(1)).toEqual([
      { id: events[0].id, event: { type: 'title', title: 'Example' } },
      { id: events[0].id, event: { type: 'favicon', url: 'https://example.com/b.png' } },
      { id: events[0].id, event: { type: 'audio', audible: true, muted: false } }
    ])
    const info = service.list()[0]
    expect(info.title).toBe('Example')
    expect(info.favicon).toBe('https://example.com/b.png')
    expect(info.audio).toBe(true)
  })

  it('empty favicon list reports null', () => {
    const { service, views, events } = harness()
    service.create('https://example.com')
    views[0].webContents.emit('page-favicon-updated', {}, [])
    expect(events[1].event).toEqual({ type: 'favicon', url: null })
  })

  it('loading events toggle the flag', () => {
    const { service, views, events } = harness()
    service.create('https://example.com')
    const wc = views[0].webContents
    wc.emit('did-stop-loading', {})
    expect(events[1].event).toEqual({ type: 'loading', loading: false })
    wc.emit('did-start-loading', {})
    expect(events[2].event).toEqual({ type: 'loading', loading: true })
  })

  it('window open handler denies and opens a background tab in the same profile', () => {
    const { service, views, events } = harness()
    service.create('https://example.com', 'work')
    const result = views[0].webContents.openHandler!({ url: 'https://popup.example' })
    expect(result).toEqual({ action: 'deny' })
    expect(views).toHaveLength(2)
    expect(views[1].partition).toBe('persist:browser-work')
    expect(views[1].webContents.url).toBe('https://popup.example')
    expect(events[1].event).toEqual({ type: 'created', tab: service.list()[1] })
  })

  it('caps the number of tabs', () => {
    const { service } = harness()
    for (let i = 0; i < 32; i += 1) expect(service.create(`https://example.com/${i}`)).not.toBeNull()
    expect(service.create('https://example.com/overflow')).toBeNull()
  })

  it('activate attaches the view and applies stored bounds', () => {
    const { service, win, views } = harness()
    const tab = service.create('https://example.com')!
    service.setBounds(tab.id, { x: 10.4, y: 20, width: 300, height: 400 })
    expect(views[0].bounds).toBeNull()
    expect(service.activate(tab.id)).toBe(true)
    expect(win.added).toEqual([views[0]])
    expect(views[0].bounds).toEqual({ x: 10, y: 20, width: 300, height: 400 })
  })

  it('setBounds applies immediately to the active tab', () => {
    const { service, views } = harness()
    const tab = service.create('https://example.com')!
    service.activate(tab.id)
    service.setBounds(tab.id, { x: 0, y: 0, width: 200, height: 100 })
    expect(views[0].bounds).toEqual({ x: 0, y: 0, width: 200, height: 100 })
  })

  it('activate switches views and activate(null) detaches', () => {
    const { service, win, views } = harness()
    const a = service.create('https://a.example')!
    const b = service.create('https://b.example')!
    service.activate(a.id)
    service.activate(b.id)
    expect(win.added).toEqual([views[0], views[1]])
    expect(win.removed).toEqual([views[0]])
    service.activate(null)
    expect(win.removed).toEqual([views[0], views[1]])
  })

  it('activate of an unknown tab returns false', () => {
    const { service } = harness()
    expect(service.activate('nope')).toBe(false)
  })

  it('toggleDevTools docks a devtools view over the tab and toggles it off again', () => {
    const { service, win, views, events } = harness()
    const tab = service.create('https://example.com')!
    service.activate(tab.id)
    expect(service.toggleDevTools(tab.id)).toBe(true)
    const devView = views[1]
    expect(devView.partition).toBe('persist:browser-default')
    expect(views[0].webContents.devToolsTarget).toBe(devView.webContents)
    expect(views[0].webContents.devToolsMode).toBe('detach')
    expect(win.added).toEqual([views[0], devView])
    expect(service.list()[0].devToolsOpen).toBe(true)
    expect(events[1].event).toEqual({ type: 'devtools', open: true })
    service.setDevToolsBounds({ x: 300.4, y: 400, width: 420, height: 240 })
    expect(devView.bounds).toEqual({ x: 300, y: 400, width: 420, height: 240 })
    expect(service.toggleDevTools(tab.id)).toBe(false)
    expect(win.removed).toContain(devView)
    expect(views[0].webContents.devToolsClosed).toBe(true)
    expect(devView.webContents.closed).toBe(true)
    expect(service.list()[0].devToolsOpen).toBe(false)
    expect(events[2].event).toEqual({ type: 'devtools', open: false })
    expect(service.toggleDevTools('nope')).toBeNull()
  })

  it('reopening devtools builds a fresh dock view with the stored bounds', () => {
    const { service, views } = harness()
    const tab = service.create('https://example.com')!
    service.activate(tab.id)
    service.toggleDevTools(tab.id)
    service.setDevToolsBounds({ x: 10.6, y: 20, width: 300, height: 180 })
    service.toggleDevTools(tab.id)
    expect(views[1].webContents.closed).toBe(true)
    expect(service.toggleDevTools(tab.id)).toBe(true)
    expect(views).toHaveLength(3)
    expect(views[2].bounds).toEqual({ x: 11, y: 20, width: 300, height: 180 })
    expect(views[0].webContents.devToolsTarget).toBe(views[2].webContents)
  })

  it('closing the browser panel keeps the dock and reattaches the same view', () => {
    const { service, win, views } = harness()
    const tab = service.create('https://example.com')!
    service.activate(tab.id)
    service.toggleDevTools(tab.id)
    service.activate(null)
    expect(win.removed).toEqual([views[0], views[1]])
    service.activate(tab.id)
    expect(win.added).toEqual([views[0], views[1], views[0], views[1]])
    expect(views).toHaveLength(2)
    expect(service.list()[0].devToolsOpen).toBe(true)
  })

  it('switching tabs retargets the open devtools dock to the new tab', () => {
    const { service, win, views, events } = harness()
    const a = service.create('https://a.example')!
    const b = service.create('https://b.example')!
    service.activate(a.id)
    service.toggleDevTools(a.id)
    service.activate(b.id)
    expect(win.added).toEqual([views[0], views[2], views[1], views[3]])
    expect(win.removed).toEqual([views[0], views[2]])
    expect(views).toHaveLength(4)
    expect(views[0].webContents.devToolsClosed).toBe(true)
    expect(views[2].webContents.closed).toBe(true)
    expect(views[1].webContents.devToolsTarget).toBe(views[3].webContents)
    expect(service.list().find((tab) => tab.id === a.id)!.devToolsOpen).toBe(false)
    expect(service.list().find((tab) => tab.id === b.id)!.devToolsOpen).toBe(true)
    expect(events.filter((e) => e.event.type === 'devtools')).toEqual([
      { id: a.id, event: { type: 'devtools', open: true } },
      { id: a.id, event: { type: 'devtools', open: false } },
      { id: b.id, event: { type: 'devtools', open: true } }
    ])
  })

  it('a late devtools-closed from the previously inspected tab keeps the new dock', () => {
    const { service, views } = harness()
    const a = service.create('https://a.example')!
    const b = service.create('https://b.example')!
    service.activate(a.id)
    service.toggleDevTools(a.id)
    service.activate(b.id)
    views[0].webContents.emit('devtools-closed', {})
    expect(views[3].webContents.closed).toBe(false)
    expect(service.list().find((tab) => tab.id === b.id)!.devToolsOpen).toBe(true)
  })

  it('closing the inspected tab closes the devtools dock', () => {
    const { service, views, events } = harness()
    const tab = service.create('https://example.com')!
    service.toggleDevTools(tab.id)
    service.close(tab.id)
    expect(views[0].webContents.closed).toBe(true)
    expect(views[1].webContents.closed).toBe(true)
    expect(events.filter((e) => e.event.type === 'devtools')).toHaveLength(2)
  })

  it('devtools-closed from the inspected page detaches the dock', () => {
    const { service, win, views } = harness()
    const tab = service.create('https://example.com')!
    service.activate(tab.id)
    service.toggleDevTools(tab.id)
    views[0].webContents.emit('devtools-closed', {})
    expect(win.removed).toContain(views[1])
    expect(views[1].webContents.closed).toBe(true)
    expect(service.list()[0].devToolsOpen).toBe(false)
  })

  it('navigate/back/forward/reload reach the webContents and report unknown tabs', () => {
    const { service, views } = harness()
    const tab = service.create('https://example.com')!
    expect(service.navigate(tab.id, 'https://other.example')).toBe(true)
    expect(views[0].webContents.url).toBe('https://other.example')
    expect(service.back(tab.id)).toBe(true)
    expect(service.forward(tab.id)).toBe(true)
    expect(service.reload(tab.id)).toBe(true)
    expect(service.navigate('nope', 'https://x')).toBe(false)
    expect(service.back('nope')).toBe(false)
  })

  it('toggleMute flips the flag on webContents and in the snapshot', () => {
    const { service, views, events } = harness()
    const tab = service.create('https://example.com')!
    expect(service.toggleMute(tab.id)).toBe(true)
    expect(views[0].webContents.muted).toBe(true)
    expect(service.list()[0].muted).toBe(true)
    expect(events[1].event).toEqual({ type: 'audio', audible: false, muted: true })
    expect(service.toggleMute(tab.id)).toBe(true)
    expect(views[0].webContents.muted).toBe(false)
    expect(service.toggleMute('nope')).toBe(false)
  })

  it('audio-state-changed keeps the muted flag from the event args', () => {
    const { service, views } = harness()
    service.create('https://example.com')
    views[0].webContents.emit('audio-state-changed', {}, true, true)
    expect(service.list()[0].audio).toBe(true)
    expect(service.list()[0].muted).toBe(true)
  })

  it('setZoomLevel snaps to the chrome ladder, persists per origin and emits zoom', () => {
    const { service, views, events, zoom } = harness()
    const tab = service.create('https://example.com')!
    expect(service.setZoomLevel(tab.id, 1)).toBe(1)
    expect(views[0].webContents.zoomLevel).toBe(1)
    expect(zoom.getZoomLevel('default', 'https://example.com')).toBe(1)
    expect(service.list()[0].zoomLevel).toBe(1)
    expect(events[1].event).toEqual({ type: 'zoom', level: 1 })
    expect(service.setZoomLevel(tab.id, 99)).toBe(10)
    expect(service.setZoomLevel(tab.id, -99)).toBe(-7)
    expect(service.setZoomPercent(tab.id, 150)).toBe(5)
    expect(service.setZoomPercent(tab.id, 100)).toBe(0)
    expect(service.setZoomLevel('nope', 1)).toBeNull()
  })

  it('navigation applies the stored per-origin zoom level', () => {
    const { service, views, events } = harness()
    const tab = service.create('https://example.com')!
    service.setZoomLevel(tab.id, 1)
    service.navigate(tab.id, 'https://other.example')
    views[0].webContents.emit('did-navigate', {}, 'https://other.example')
    expect(views[0].webContents.zoomLevel).toBe(0)
    service.navigate(tab.id, 'https://example.com/again')
    views[0].webContents.emit('did-navigate', {}, 'https://example.com/again')
    expect(views[0].webContents.zoomLevel).toBe(1)
    expect(service.list()[0].zoomLevel).toBe(1)
    expect(events.at(-2)!.event).toEqual({ type: 'zoom', level: 1 })
  })

  it('zoomStep moves along the ladder (in/out/reset)', () => {
    const { service } = harness()
    const tab = service.create('https://example.com')!
    expect(service.zoomStep(tab.id, 'in')).toBe(1)
    expect(service.zoomStep(tab.id, 'in')).toBe(2)
    expect(service.zoomStep(tab.id, 'out')).toBe(1)
    expect(service.zoomStep(tab.id, 'reset')).toBe(0)
    expect(service.zoomStep('nope', 'in')).toBeNull()
  })

  it('zoom set before the first navigation is stored when the tab reaches an origin', () => {
    const { service, views, zoom } = harness()
    const tab = service.create('about:blank')!
    expect(service.setZoomPercent(tab.id, 161)).toBe(5)
    expect(zoom.getZoomLevel('default', 'https://example.com')).toBe(0)
    service.navigate(tab.id, 'https://example.com')
    views[0].webContents.emit('did-navigate', {}, 'https://example.com')
    expect(zoom.getZoomLevel('default', 'https://example.com')).toBe(5)
    expect(views[0].webContents.zoomLevel).toBe(5)
    expect(service.list()[0].zoomLevel).toBe(5)
  })

  it('close detaches, destroys the webContents and emits closed', () => {
    const { service, win, views, events } = harness()
    const tab = service.create('https://example.com')!
    service.activate(tab.id)
    service.close(tab.id)
    expect(win.removed).toContain(views[0])
    expect(views[0].webContents.closed).toBe(true)
    expect(service.list()).toEqual([])
    expect(events.filter((e) => e.event.type === 'closed')).toHaveLength(1)
    service.close(tab.id)
    expect(events.filter((e) => e.event.type === 'closed')).toHaveLength(1)
    expect(events.at(-1)?.event).toEqual({ type: 'closed-changed', count: 1 })
  })

  it('close of the active tab clears the active id', () => {
    const { service, win, views } = harness()
    const a = service.create('https://a.example')!
    const b = service.create('https://b.example')!
    service.activate(a.id)
    service.close(a.id)
    service.activate(b.id)
    expect(win.added).toEqual([views[0], views[1]])
    expect(win.removed).toEqual([views[0]])
  })

  it('main-frame load failures are reported, aborts and subframes are not', () => {
    const { service, views, events } = harness()
    service.create('https://example.com')
    const wc = views[0].webContents
    wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://example.com', true)
    wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://example.com', false)
    expect(events).toHaveLength(1)
    wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://example.com', true)
    expect(events[1].event).toEqual({ type: 'failed', description: 'ERR_NAME_NOT_RESOLVED' })
  })

  it('renderer crash closes the tab', () => {
    const { service, views, events } = harness()
    const tab = service.create('https://example.com')!
    views[0].webContents.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(views[0].webContents.closed).toBe(true)
    expect(service.list()).toEqual([])
    expect(events.filter((e) => e.event.type === 'closed')).toHaveLength(1)
    expect(tab.id).not.toBe('')
  })

  it('disposeAll closes every tab', () => {
    const { service, views } = harness()
    service.create('https://a.example')
    service.create('https://b.example')
    service.disposeAll()
    expect(views.every((v) => v.webContents.closed)).toBe(true)
    expect(service.list()).toEqual([])
  })

  it('setBounds of an unknown tab is a no-op', () => {
    const { service } = harness()
    expect(() => service.setBounds('nope', { x: 0, y: 0, width: 10, height: 10 })).not.toThrow()
  })

  it('navigations are recorded in the profile history with the title backfilled', () => {
    const { service, views, history } = harness()
    service.create('https://example.com', 'work')
    const wc = views[0].webContents
    wc.emit('did-navigate', {}, 'https://example.com/page')
    wc.emit('did-navigate-in-page', {}, 'https://example.com/page#anchor', true)
    wc.emit('did-navigate-in-page', {}, 'https://cdn.example/frame', false)
    wc.emit('page-title-updated', {}, 'Example page')
    const visits = history.search('work', '')
    expect(visits.map((v) => v.url)).toEqual(['https://example.com/page#anchor', 'https://example.com/page'])
    expect(history.search('work', 'example page')[0]?.url).toBe('https://example.com/page#anchor')
    expect(history.search('work', 'Example page')[0]?.url).toBe('https://example.com/page#anchor')
  })

  it('about:blank navigations are not recorded in the history', () => {
    const { service, views, history } = harness()
    service.create('about:blank')
    views[0].webContents.emit('did-navigate', {}, 'about:blank')
    expect(history.search('default', '')).toEqual([])
  })

  it('closing a tab pushes it onto the reopen stack and emits closed-changed', () => {
    const { service, events } = harness()
    const tab = service.create('https://example.com', 'work')!
    service.close(tab.id)
    expect(service.closedCount()).toBe(1)
    expect(events.at(-1)?.event).toEqual({ type: 'closed-changed', count: 1 })
  })

  it('about:blank tabs are not pushed onto the reopen stack', () => {
    const { service } = harness()
    const tab = service.create('about:blank')!
    service.close(tab.id)
    expect(service.closedCount()).toBe(0)
    expect(service.reopenLast()).toBeNull()
  })

  it('reopenLast recreates the last closed tab with the same url and profile', () => {
    const { service, views, events } = harness()
    const a = service.create('https://a.example', 'work')!
    const b = service.create('https://b.example')!
    service.close(a.id)
    service.close(b.id)
    const reopened = service.reopenLast()
    expect(reopened).not.toBeNull()
    expect(reopened?.url).toBe('https://b.example')
    expect(reopened?.profileId).toBe('default')
    expect(views.at(-1)?.partition).toBe('persist:browser-default')
    expect(service.closedCount()).toBe(1)
    expect(events.at(-1)?.event).toEqual({ type: 'closed-changed', count: 1 })
    const second = service.reopenLast()
    expect(second?.url).toBe('https://a.example')
    expect(second?.profileId).toBe('work')
    expect(service.closedCount()).toBe(0)
    expect(service.reopenLast()).toBeNull()
  })

  it('reopenLast keeps the tab on the stack when creation fails', () => {
    const win = new FakeWindow()
    const history = new BrowserHistoryStore(mkdtempSync(join(tmpdir(), 'piwright-browser-service-')))
    let failFactory = false
    const service = new BrowserService({ onTabEvent: () => {} }, () => win, (partition) => {
      if (failFactory) return null
      return new FakeView(partition)
    }, history)
    const tab = service.create('https://example.com')!
    service.close(tab.id)
    failFactory = true
    expect(service.reopenLast()).toBeNull()
    expect(service.closedCount()).toBe(1)
  })

  it('caps the reopen stack', () => {
    const { service } = harness()
    for (let i = 0; i < 30; i += 1) {
      const tab = service.create(`https://example.com/${i}`)!
      service.close(tab.id)
    }
    expect(service.closedCount()).toBe(25)
    expect(service.reopenLast()?.url).toBe('https://example.com/29')
  })

  it('closeTabsOfProfile closes profile tabs and purges them from the reopen stack', () => {
    const { service, events } = harness()
    const work1 = service.create('https://w.example/1', 'work')!
    const work2 = service.create('https://w.example/2', 'work')!
    const keep = service.create('https://k.example')!
    service.close(work1.id)
    service.close(keep.id)
    expect(service.closedCount()).toBe(2)
    service.closeTabsOfProfile('work')
    // оба таба профиля work закрыты (включая открытый work2), keep уже был закрыт раньше
    expect(service.list()).toEqual([])
    // запись work1 исчезла из стека, keep остался
    expect(service.closedCount()).toBe(1)
    expect(service.reopenLast()?.url).toBe('https://k.example')
    expect(events.some((e) => e.id === work2.id && e.event.type === 'closed')).toBe(true)
    expect(events.at(-1)?.event).toEqual({ type: 'closed-changed', count: 0 })
  })
})
