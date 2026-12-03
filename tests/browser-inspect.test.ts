import { describe, expect, it, vi } from 'vitest'
import vm from 'node:vm'
import { BrowserService } from '../src/main/browser/browser-service'
import type { BrowserEvents, WebContentsViewLike } from '../src/main/browser/browser-service'
import { createBrowserCdp } from '../src/main/browser/browser-cdp'
import { createBrowserInspect } from '../src/main/browser/browser-inspect'
import { ELEMENT_GRAB_FN } from '../src/main/browser/element-grab'
import type { BrowserElementGrab, BrowserInspectPick, BrowserTabEvent } from '../src/shared/ipc-contracts'
import { formatBrowserGrab, stripPageUrl } from '../src/shared/browser-grab'

class GNode {
  nodeType = 1
  id = ''
  classes: string[] = []
  attrs: Record<string, string> = {}
  text = ''
  children: GNode[] = []
  parentElement: GNode | null = null
  styles: Record<string, string> = {}
  rect = { x: 2, y: 3, width: 40, height: 12 }

  constructor(
    public tagName: string,
    readonly ownerDocument: GDoc
  ) {}

  get classList(): string[] {
    return this.classes
  }

  get attributes(): Array<{ name: string; value: string }> {
    const attrs = this.attrs
    return Object.keys(attrs).map((name) => ({
      name,
      get value() {
        return attrs[name] ?? ''
      },
      set value(v: string) {
        attrs[name] = v
      }
    }))
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null
  }

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('')
  }

  get innerText(): string {
    return this.textContent
  }

  get previousElementSibling(): GNode | null {
    const kids = this.parentElement?.children ?? []
    const index = kids.indexOf(this)
    return index > 0 ? kids[index - 1] ?? null : null
  }

  get nextElementSibling(): GNode | null {
    const kids = this.parentElement?.children ?? []
    const index = kids.indexOf(this)
    return index >= 0 && index < kids.length - 1 ? kids[index + 1] ?? null : null
  }

  getBoundingClientRect(): { x: number; y: number; width: number; height: number } {
    return this.rect
  }

  cloneNode(deep: boolean): GNode {
    const copy = new GNode(this.tagName, this.ownerDocument)
    copy.id = this.id
    copy.classes = [...this.classes]
    copy.attrs = { ...this.attrs }
    copy.text = this.text
    if (deep) {
      for (const child of this.children) {
        const cloned = child.cloneNode(true)
        cloned.parentElement = copy
        copy.children.push(cloned)
      }
    }
    return copy
  }

  get outerHTML(): string {
    const attrs = Object.entries(this.attrs)
      .map(([key, value]) => ` ${key}="${value}"`)
      .join('')
    const id = this.id === '' ? '' : ` id="${this.id}"`
    const cls = this.classes.length === 0 ? '' : ` class="${this.classes.join(' ')}"`
    const inner = `${this.text}${this.children.map((child) => child.outerHTML).join('')}`
    const tag = this.tagName.toLowerCase()
    return `<${tag}${id}${cls}${attrs}>${inner}</${tag}>`
  }
}

class GDoc {
  documentElement: GNode
  body: GNode

  constructor() {
    this.documentElement = new GNode('HTML', this)
    this.body = new GNode('BODY', this)
    this.body.parentElement = this.documentElement
    this.documentElement.children.push(this.body)
  }

  add(parent: GNode, tag: string, init?: (node: GNode) => void): GNode {
    const node = new GNode(tag, this)
    node.parentElement = parent
    parent.children.push(node)
    init?.(node)
    return node
  }

  querySelectorAll(selector: string): { length: number; [index: number]: GNode } {
    const found = this.matchAll(selector)
    const list = found as { length: number; [index: number]: GNode }
    list.length = found.length
    return list
  }

  private matchAll(selector: string): GNode[] {
    const parts = selector.split(' > ')
    const all: GNode[] = []
    const walk = (node: GNode): void => {
      all.push(node)
      for (const child of node.children) walk(child)
    }
    walk(this.documentElement)
    return all.filter((el) => {
      let node: GNode | null = el
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (node === null || !compoundMatches(node, parts[i] ?? '')) return false
        if (i > 0) node = node.parentElement
      }
      return true
    })
  }
}

function compoundMatches(el: GNode, part: string): boolean {
  let rest = part
  let tag: string | null = null
  const tagMatch = /^[a-z][a-z0-9-]*/.exec(rest)
  if (tagMatch !== null) {
    tag = tagMatch[0]
    rest = rest.slice(tagMatch[0].length)
  }
  let id: string | null = null
  const classes: string[] = []
  let nth: number | null = null
  while (rest.length > 0) {
    if (rest.startsWith('#')) {
      const idMatch = /^#([A-Za-z0-9_-]+)/.exec(rest)
      if (idMatch === null) return false
      id = idMatch[1] ?? null
      rest = rest.slice(idMatch[0].length)
    } else if (rest.startsWith('.')) {
      const classMatch = /^\.([A-Za-z0-9_-]+)/.exec(rest)
      if (classMatch === null) return false
      classes.push(classMatch[1] ?? '')
      rest = rest.slice(classMatch[0].length)
    } else if (rest.startsWith(':nth-of-type(')) {
      const nthMatch = /^:nth-of-type\((\d+)\)/.exec(rest)
      if (nthMatch === null) return false
      nth = Number(nthMatch[1])
      rest = rest.slice(nthMatch[0].length)
    } else {
      return false
    }
  }
  if (tag !== null && el.tagName.toLowerCase() !== tag) return false
  if (id !== null && el.id !== id) return false
  if (classes.some((cls) => !el.classes.includes(cls))) return false
  if (nth !== null) {
    const siblings = (el.parentElement?.children ?? []).filter((child) => child.tagName === el.tagName)
    if (siblings.indexOf(el) + 1 !== nth) return false
  }
  return true
}

function grab(el: GNode, doc: GDoc): Record<string, unknown> {
  const context = vm.createContext({
    document: doc,
    CSS: { escape: (value: string) => value },
    window: { scrollX: 4, scrollY: 9 },
    getComputedStyle: (node: GNode) => ({ getPropertyValue: (prop: string) => node.styles[prop] ?? '' }),
    el,
    out: null as unknown
  })
  vm.runInContext(`out = (${ELEMENT_GRAB_FN}).call(el)`, context)
  return context['out'] as Record<string, unknown>
}

describe('element grab in page', () => {
  it('builds a unique selector, drops hash classes, redacts secrets and clips html', () => {
    const doc = new GDoc()
    const h1 = doc.add(doc.body, 'H1', (node) => {
      node.id = 'greeting'
      node.classes = ['hello', 'css-abc123']
      node.text = 'Example Domain'
      node.styles = { display: 'block', color: 'rgb(0, 0, 0)' }
    })
    doc.add(doc.body, 'P', (node) => {
      node.text = 'before'
    })
    const target = doc.add(doc.body, 'P', (node) => {
      node.classes = ['title', 'css-zzzz', 'sc-abcd', 'Widget__a1b2c3']
      node.text = 'target text'
    })
    doc.add(doc.body, 'P', (node) => {
      node.text = 'after'
    })
    const secret = doc.add(doc.body, 'INPUT', (node) => {
      node.attrs = { type: 'password', name: 'password', value: 'hunter2', 'data-token': 'sek' }
    })
    const dupA = doc.add(doc.body, 'DIV')
    const dupB = doc.add(doc.body, 'DIV')

    const heading = grab(h1, doc)
    expect(heading['ok']).toBe(true)
    expect(heading['selector']).toBe('#greeting')
    expect(String(heading['selector'])).not.toContain('css-')
    expect(doc.querySelectorAll(String(heading['selector'])).length).toBe(1)
    expect(heading['tag']).toBe('h1')
    expect((heading['styles'] as Record<string, string>)['display']).toBe('block')
    expect(Object.keys(heading['styles'] as object)).toHaveLength(16)
    expect(heading['rect']).toEqual({
      viewport: { x: 2, y: 3, width: 40, height: 12 },
      page: { x: 6, y: 12, width: 40, height: 12 }
    })

    const paragraph = grab(target, doc)
    expect(paragraph['selector']).toBe('p.title')
    expect(String(paragraph['selector'])).not.toMatch(/css-|sc-|Widget__/)
    expect(doc.querySelectorAll(String(paragraph['selector'])).length).toBe(1)
    expect(paragraph['text']).toBe('target text')
    expect(paragraph['nearby']).toContain('before')
    expect(paragraph['nearby']).toContain('after')

    const hidden = grab(secret, doc)
    expect(String(hidden['htmlSnippet'])).not.toContain('hunter2')
    expect(String(hidden['htmlSnippet'])).not.toContain('sek')
    expect(String(hidden['htmlSnippet'])).toContain('[redacted]')
    expect(doc.querySelectorAll(String(hidden['selector'])).length).toBe(1)

    expect(String(grab(dupA, doc)['selector'])).not.toBe(String(grab(dupB, doc)['selector']))
    expect(doc.querySelectorAll(String(grab(dupA, doc)['selector'])).length).toBe(1)
    expect(doc.querySelectorAll(String(grab(dupB, doc)['selector'])).length).toBe(1)

    const long = doc.add(doc.body, 'SPAN', (node) => {
      node.text = 'x'.repeat(5000)
    })
    const clipped = grab(long, doc)
    expect(String(clipped['htmlSnippet']).length).toBeLessThanOrEqual(4096)
  })
})

describe('formatBrowserGrab', () => {
  it('lists the pick fields and strips query and hash from urls', () => {
    expect(stripPageUrl('https://example.com/path?token=1#h')).toBe('https://example.com/path')
    expect(stripPageUrl('not a url?x=1#y')).toBe('not a url')
    const grabPayload: BrowserElementGrab = {
      url: 'https://example.com/',
      title: 'Example',
      tabId: 'tab-1',
      tag: 'h1',
      selector: 'h1',
      role: 'heading',
      name: 'Example',
      rect: {
        viewport: { x: 0, y: 1, width: 2, height: 3 },
        page: { x: 0, y: 4, width: 2, height: 3 }
      },
      text: 'Hello',
      nearby: 'near',
      htmlSnippet: '<h1>Hello</h1>',
      styles: { display: 'block' }
    }
    const text = formatBrowserGrab(grabPayload)
    for (const field of ['url: https://example.com/', 'title: Example', 'tab: tab-1', 'tag: h1', 'selector: h1', 'role: heading', 'name: Example', 'text: Hello', 'nearby: near', 'display: block', '<h1>Hello</h1>']) {
      expect(text).toContain(field)
    }
    expect(text).toContain('viewport 2×3 at (0, 1)')
    expect(text).toContain('page 2×3 at (0, 4)')
  })
})

type Listener = (...args: unknown[]) => void

class RawDebugger {
  byEvent = new Map<string, Listener[]>()
  commands: { method: string; params: Record<string, unknown> | undefined }[] = []
  attached = 0
  detached = 0
  isAttachedFlag = false
  pageGrab: Record<string, unknown> = {
    ok: true,
    tag: 'h1',
    selector: 'h1',
    text: 'Example',
    nearby: 'more',
    htmlSnippet: '<h1>Example</h1>',
    styles: { display: 'block' },
    rect: {
      viewport: { x: 0, y: 0, width: 10, height: 8 },
      page: { x: 0, y: 8, width: 10, height: 8 }
    }
  }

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
    if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'tid' } }
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } }
    if (method === 'Accessibility.queryAXTree') return { nodes: [{ role: { value: 'heading' }, name: { value: 'Example' } }] }
    if (method === 'Runtime.callFunctionOn') return { result: { type: 'object', value: this.pageGrab } }
    return {}
  }

  on(event: string, listener: Listener): void {
    const list = this.byEvent.get(event) ?? []
    list.push(listener)
    this.byEvent.set(event, list)
  }

  emitMessage(method: string, params: unknown): void {
    for (const listener of this.byEvent.get('message') ?? []) listener({}, method, params)
  }
}

class FakeWebContents {
  url = ''
  title = ''
  debugger = new RawDebugger()
  private listeners = new Map<string, Listener[]>()
  navigationHistory = { canGoBack: (): boolean => false, canGoForward: (): boolean => false }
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
  setAudioMuted(): void {}
  getZoomLevel(): number {
    return 0
  }
  setZoomLevel(): void {}
  setDevToolsWebContents(): void {}
  openDevTools(): void {}
  closeDevTools(): void {}
  setWindowOpenHandler(): void {}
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
  constructor(public partition: string) {}
  setBounds(): void {}
}

describe('browser inspect service', () => {
  it('arms searchForNode, maps a pick, then leaves inspect mode', async () => {
    const withCdp = (() => {
      const viewsLocal: FakeView[] = []
      let cdpLocal: ReturnType<typeof createBrowserCdp> | null = null
      let inspectLocal: ReturnType<typeof createBrowserInspect> | null = null
      const picksLocal: BrowserInspectPick[] = []
      const events: BrowserTabEvent[] = []
      void events
      const sink: BrowserEvents = {
        onTabEvent: (id, event) => {
          inspectLocal?.onTabEvent(id, event)
          cdpLocal?.onTabEvent(id, event)
        }
      }
      const serviceLocal = new BrowserService(sink, () => ({ contentView: { addChildView: () => {}, removeChildView: () => {} } }), (partition) => {
        const view = new FakeView(partition)
        viewsLocal.push(view)
        return view
      })
      cdpLocal = createBrowserCdp(serviceLocal, {
        appVersion: '0.9.1',
        product: 'Chrome/1',
        userAgent: 'PiWright',
        jsVersion: 'V8/1'
      })
      inspectLocal = createBrowserInspect({
        cdp: cdpLocal,
        browser: serviceLocal,
        emitPick: (pick) => picksLocal.push(pick)
      })
      return { serviceLocal, inspectLocal, viewsLocal, picksLocal, cdpLocal }
    })()
    await withCdp.cdpLocal.applyEnabled(true)
    const tab = withCdp.serviceLocal.create('https://example.com/path?token=1#frag')
    expect(tab).not.toBeNull()
    withCdp.viewsLocal[0]!.webContents.title = 'Example Domain'
    await vi.waitFor(() => expect(withCdp.viewsLocal[0]!.webContents.debugger.commands.some((command) => command.method === 'Target.getTargetInfo')).toBe(true))
    const armed = await withCdp.inspectLocal.set(tab!.id, true)
    expect(armed).toEqual({ ok: true, error: null, on: true })
    expect(withCdp.serviceLocal.list()[0]?.inspecting).toBe(true)
    const dbg = withCdp.viewsLocal[0]!.webContents.debugger
    const armMethods = dbg.commands.map((command) => command.method)
    expect(armMethods.indexOf('DOM.enable')).toBeLessThan(armMethods.indexOf('Overlay.enable'))
    expect(armMethods.indexOf('Overlay.enable')).toBeLessThan(armMethods.indexOf('Overlay.setInspectMode'))
    const search = dbg.commands.find((command) => command.method === 'Overlay.setInspectMode' && command.params?.['mode'] === 'searchForNode')
    expect(search?.params?.['highlightConfig']).toBeTruthy()
    expect(dbg.commands.some((command) => command.method === 'Overlay.setInspectMode' && command.params?.['mode'] === 'searchForNode')).toBe(true)
    expect(dbg.commands.some((command) => command.method === 'Overlay.setInspectMode' && command.params?.['mode'] === 'inspect')).toBe(false)
    dbg.emitMessage('Overlay.inspectNodeRequested', { backendNodeId: 7 })
    await vi.waitFor(() => expect(withCdp.picksLocal).toHaveLength(1))
    const grabPayload = withCdp.picksLocal[0]!.grab
    expect(grabPayload.url).toBe('https://example.com/path')
    expect(grabPayload.title).toBe('Example Domain')
    expect(grabPayload.tabId).toBe(tab!.id)
    expect(grabPayload.tag).toBe('h1')
    expect(grabPayload.selector).toBe('h1')
    expect(grabPayload.role).toBe('heading')
    expect(grabPayload.name).toBe('Example')
    expect(grabPayload.htmlSnippet).toBe('<h1>Example</h1>')
    await vi.waitFor(() => expect(withCdp.serviceLocal.list()[0]?.inspecting).toBe(false))
    expect(dbg.commands.some((command) => command.method === 'Overlay.setInspectMode' && command.params?.['mode'] === 'none')).toBe(true)
    const fn = dbg.commands.find((command) => command.method === 'Runtime.callFunctionOn')
    expect(fn?.params?.['functionDeclaration']).toBe(ELEMENT_GRAB_FN)
    expect(fn?.params?.['returnByValue']).toBe(true)
    await expect(withCdp.inspectLocal.set('missing', true)).resolves.toEqual({ ok: false, error: 'Unknown tab', on: null })
    withCdp.cdpLocal.dispose()
  })
})
