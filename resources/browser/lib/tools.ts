/** Логика тулов встроенного браузера (spec/browser-plan.md, задача 4). Не зависит от pi —
 *  регистрация в index.ts, тесты гоняют функции против фейк-CDP-сервера. Все тулзы работают
 *  с первой открытой вкладкой прокси через browser-endpoint (Target.attachToTarget flatten):
 *  navigate/click/fill/snapshot/screenshot, refs элементов — из последнего snapshot. */
import { CdpConnection, listPages, waitForEvent } from './cdp'

/** Endpoint HTTP-вызова (listPages/createTab); WS-часть — CdpConnection. */
async function createTab(endpoint: string, url: string): Promise<void> {
  const res = await fetch(`http://${endpoint}/json/new?url=${encodeURIComponent(url)}`, { method: 'PUT' })
  if (!res.ok) throw new Error(`Could not create a browser tab (HTTP ${res.status})`)
  await res.json()
}

export interface BrowserToolResult {
  text: string
  details?: Record<string, unknown>
  images?: { data: string; mimeType: string }[]
}

interface RefEntry {
  ref: string
  role: string
  name: string
  backendDOMNodeId?: number
}

interface BrowserState {
  conn: CdpConnection
  sessionId: string
  targetId: string
  refs: Map<string, RefEntry>
  domEnabled: boolean
}

interface AxNode {
  nodeId: string
  backendDOMNodeId?: number
  ignored?: boolean
  role?: { value?: string }
  name?: { value?: string }
  description?: { value?: string }
  value?: { value?: unknown }
  properties?: { name: string; value: { value?: unknown } }[]
  childIds?: string[]
}

const SNAPSHOT_MAX_CHARS = 30000
const LOAD_TIMEOUT_MS = 10000
/** Строчные фрагменты a11y-дерева: шум, дублирующий текст StaticText. */
const SKIP_ROLES = new Set(['InlineTextBox', 'LineBreak'])

let state: BrowserState | null = null

function readEndpoint(): string {
  const endpoint = process.env['PIWRIGHT_BROWSER_CDP']
  if (endpoint === undefined || endpoint.length === 0) {
    throw new Error(
      'PIWRIGHT_BROWSER_CDP is not set — the browser feature is disabled, or this session was started before it was enabled (create a new session).'
    )
  }
  return endpoint
}

function invalidate(): void {
  if (state === null) return
  state.conn.close()
  state = null
}

/** Сброс кэша соединения — прокси перезапустился/endpoint сменился; также для тестов. */
export function resetBrowserConnection(): void {
  invalidate()
}

function isConnectionError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return (
    message.includes('CDP connection closed') ||
    message.includes('Session not found') ||
    message.includes('Target is not attached') ||
    message.includes('WebSocket') ||
    message.includes('fetch failed') ||
    message.includes('ECONNREFUSED')
  )
}

async function acquire(): Promise<BrowserState> {
  if (state !== null) return state
  const endpoint = readEndpoint()
  let pages = await listPages(endpoint)
  if (pages.length === 0) {
    // Табов нет — создаём сами (прокси умеет /json/new): сессия может быть заспавнена
    // до того, как пользователь открыл панель и добавил вкладку.
    await createTab(endpoint, 'about:blank')
    pages = await listPages(endpoint)
    if (pages.length === 0) {
      throw new Error('No browser tabs are open and creating one failed — open the browser panel and add a tab first.')
    }
  }
  const conn = await CdpConnection.connect(endpoint)
  const attached = await conn.send('Target.attachToTarget', { targetId: pages[0].id, flatten: true })
  state = {
    conn,
    sessionId: String(attached['sessionId'] ?? ''),
    targetId: pages[0].id,
    refs: new Map(),
    domEnabled: false
  }
  return state
}

/** Одна сессия на вызов; connection-ошибки → переподключение и один повтор. */
async function runWithSession<T>(fn: (s: BrowserState) => Promise<T>): Promise<T> {
  const first = await acquire()
  try {
    return await fn(first)
  } catch (err) {
    if (!isConnectionError(err)) throw err
    invalidate()
    const second = await acquire()
    return await fn(second)
  }
}

function errorResult(err: unknown): BrowserToolResult {
  return { text: err instanceof Error ? err.message : String(err) }
}

function property(node: AxNode, name: string): unknown {
  return node.properties?.find((entry) => entry.name === name)?.value?.value
}

function quoted(text: string): string {
  return text.length > 0 ? ` "${text.replace(/"/g, "'")}"` : ''
}

function renderNode(node: AxNode, depth: number, lines: string[], refs: Map<string, RefEntry>): void {
  const role = String(node.role?.value ?? 'generic')
  const name = String(node.name?.value ?? '')
  const ref = `e${node.nodeId}`
  const extras: string[] = []
  const level = property(node, 'level')
  if (typeof level === 'number') extras.push(`[level=${level}]`)
  const url = property(node, 'url')
  if (typeof url === 'string' && url.length > 0) extras.push(`url=${url}`)
  const value = node.value?.value
  if (typeof value === 'string' && value.length > 0) extras.push(`value=${JSON.stringify(value)}`)
  lines.push(`${'  '.repeat(depth)}- ${role}${quoted(name)}${extras.length > 0 ? ` ${extras.join(' ')}` : ''} [ref=${ref}]`)
  refs.set(ref, { ref, role, name, backendDOMNodeId: node.backendDOMNodeId })
}

/** Обход a11y-дерева: ignored-ноды не рендерятся, но потомки их поднимаются;
 *  безымянные generic с одним видимым ребёнком схлопываются. */
function walkTree(nodes: AxNode[], refs: Map<string, RefEntry>): string[] {
  const byId = new Map<string, AxNode>()
  for (const node of nodes) byId.set(node.nodeId, node)
  const isChild = new Set<string>()
  for (const node of nodes) for (const childId of node.childIds ?? []) isChild.add(childId)
  const lines: string[] = []
  const childrenOf = (node: AxNode): AxNode[] =>
    (node.childIds ?? []).map((id) => byId.get(id)).filter((child): child is AxNode => child !== undefined)
  const visit = (node: AxNode, depth: number): void => {
    if (node.ignored === true) {
      for (const child of childrenOf(node)) visit(child, depth)
      return
    }
    const role = String(node.role?.value ?? 'generic')
    if (SKIP_ROLES.has(role)) return
    const children = childrenOf(node)
    const visible = children.filter((child) => child.ignored !== true && !SKIP_ROLES.has(String(child.role?.value ?? 'generic')))
    const name = String(node.name?.value ?? '')
    if (role === 'generic' && name.length === 0 && visible.length === 1 && children.length === 1) {
      visit(visible[0], depth)
      return
    }
    renderNode(node, depth, lines, refs)
    for (const child of children) visit(child, depth + 1)
  }
  for (const node of nodes) {
    if (isChild.has(node.nodeId)) continue
    visit(node, 0)
  }
  return lines
}

/** browser_navigate: открывает url в первой вкладке, ждёт load, возвращает title/url. */
export async function browserNavigate(params: { url: string }): Promise<BrowserToolResult> {
  try {
    return await runWithSession(async (s) => {
      await s.conn.send('Page.navigate', { url: params.url }, s.sessionId)
      try {
        await waitForEvent(s.conn, 'Page.loadEventFired', s.sessionId, null, LOAD_TIMEOUT_MS)
      } catch {
        // таймаут загрузки — отдаём то, что успело загрузиться
      }
      s.refs.clear()
      const evaluated = await s.conn.send(
        'Runtime.evaluate',
        { expression: 'JSON.stringify({ title: document.title, url: location.href })', returnByValue: true },
        s.sessionId
      )
      const value = (evaluated['result'] as { value?: unknown } | undefined)?.['value']
      let title = ''
      let finalUrl = params.url
      if (typeof value === 'string') {
        try {
          const parsed = JSON.parse(value) as { title?: unknown; url?: unknown }
          if (typeof parsed.title === 'string') title = parsed.title
          if (typeof parsed.url === 'string') finalUrl = parsed.url
        } catch {
          // не JSON — оставляем дефолты
        }
      }
      return {
        text: `Navigated to ${finalUrl}${title.length > 0 ? `\nTitle: ${title}` : ''}\nRun browser_snapshot to see interactive elements.`,
        details: { url: finalUrl, title }
      }
    })
  } catch (err) {
    return errorResult(err)
  }
}

/** browser_snapshot: компактное a11y-дерево первой вкладки с refs элементов. */
export async function browserSnapshot(): Promise<BrowserToolResult> {
  try {
    return await runWithSession(async (s) => {
      // Без Accessibility.enable Electron-debugger отдаёт пустой nodes[].
      await s.conn.send('Accessibility.enable', {}, s.sessionId)
      const tree = await s.conn.send('Accessibility.getFullAXTree', {}, s.sessionId)
      const nodes = (tree['nodes'] as AxNode[] | undefined) ?? []
      const refs = new Map<string, RefEntry>()
      const lines = walkTree(nodes, refs)
      s.refs = refs
      const header = await s.conn.send(
        'Runtime.evaluate',
        { expression: 'JSON.stringify({ title: document.title, url: location.href })', returnByValue: true },
        s.sessionId
      )
      const headerValue = (header['result'] as { value?: unknown } | undefined)?.['value']
      let title = ''
      let url = ''
      if (typeof headerValue === 'string') {
        try {
          const parsed = JSON.parse(headerValue) as { title?: unknown; url?: unknown }
          if (typeof parsed.title === 'string') title = parsed.title
          if (typeof parsed.url === 'string') url = parsed.url
        } catch {
          // не JSON — оставляем пустые
        }
      }
      let body = lines.join('\n')
      if (body.length > SNAPSHOT_MAX_CHARS) body = `${body.slice(0, SNAPSHOT_MAX_CHARS)}\n… (truncated)`
      return {
        text: `Tab: ${title || '(untitled)'} — ${url || '(no url)'}\n\n${body}`,
        details: { refCount: refs.size }
      }
    })
  } catch (err) {
    return errorResult(err)
  }
}

function requireRef(s: BrowserState, ref: string): RefEntry {
  const entry = s.refs.get(ref)
  if (entry === undefined) {
    throw new Error(`Unknown ref ${ref} — refs come from the last browser_snapshot; run it again.`)
  }
  return entry
}

async function ensureDomEnabled(s: BrowserState): Promise<void> {
  if (s.domEnabled) return
  await s.conn.send('DOM.enable', {}, s.sessionId)
  s.domEnabled = true
}

async function elementCenter(s: BrowserState, backendDOMNodeId: number): Promise<{ x: number; y: number }> {
  await ensureDomEnabled(s)
  // Элемент может быть ниже фолда — скроллим перед снятием координат.
  await s.conn.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: backendDOMNodeId }, s.sessionId).catch(() => {})
  const quads = await s.conn.send('DOM.getContentQuads', { backendNodeId: backendDOMNodeId }, s.sessionId)
  const list = (quads['quads'] as number[][] | undefined) ?? []
  const quad = list[0]
  if (quad === undefined || quad.length < 8) {
    throw new Error(`Element has no on-screen box (is it visible?)`)
  }
  return { x: (quad[0] + quad[4]) / 2, y: (quad[1] + quad[5]) / 2 }
}

/** browser_click: клик по элементу из последнего snapshot (ref → координаты → Input). */
export async function browserClick(params: { ref: string }): Promise<BrowserToolResult> {
  try {
    return await runWithSession(async (s) => {
      const entry = requireRef(s, params.ref)
      if (entry.backendDOMNodeId === undefined) {
        throw new Error(`Ref ${params.ref} has no DOM node — run browser_snapshot again.`)
      }
      const center = await elementCenter(s, entry.backendDOMNodeId)
      await s.conn.send(
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x: center.x, y: center.y, button: 'left', clickCount: 1 },
        s.sessionId
      )
      await s.conn.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: center.x, y: center.y, button: 'left', clickCount: 1 },
        s.sessionId
      )
      return { text: `Clicked ${params.ref} (${entry.role}${quoted(entry.name)})` }
    })
  } catch (err) {
    return errorResult(err)
  }
}

/** browser_fill: заполняет элемент по ref — native setter + input event (input/textarea),
 *  выделить всё + insertText (contenteditable). */
export async function browserFill(params: { ref: string; text: string }): Promise<BrowserToolResult> {
  try {
    return await runWithSession(async (s) => {
      const entry = requireRef(s, params.ref)
      if (entry.backendDOMNodeId === undefined) {
        throw new Error(`Ref ${params.ref} has no DOM node — run browser_snapshot again.`)
      }
      const resolved = await s.conn.send('DOM.resolveNode', { backendNodeId: entry.backendDOMNodeId }, s.sessionId)
      const objectId = (resolved['object'] as { objectId?: unknown } | undefined)?.['objectId']
      if (typeof objectId !== 'string') {
        throw new Error(`Ref ${params.ref} cannot be resolved to a JS object.`)
      }
      // Input.insertText ненадёжен: a11y-узел (combobox) может быть обёрткой без фокуса.
      // input/textarea — native setter + input event (React-совместимо), contenteditable — выделить всё + insertText.
      const filled = await s.conn.send(
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration:
            'function (text) { this.focus(); if (this.isContentEditable) { const range = document.createRange(); range.selectNodeContents(this); const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range); document.execCommand("insertText", false, text); return; } const proto = this.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, "value"); if (setter && setter.set) { setter.set.call(this, text); } else { this.value = text; } this.dispatchEvent(new Event("input", { bubbles: true })); }',
          arguments: [{ value: params.text }],
          returnByValue: true
        },
        s.sessionId
      )
      const exception = (filled['result'] as { exceptionDetails?: unknown } | undefined)?.['exceptionDetails']
      if (exception !== undefined && exception !== null) {
        throw new Error(`Fill failed: ${JSON.stringify(exception).slice(0, 200)}`)
      }
      return { text: `Filled ${params.ref} (${entry.role}${quoted(entry.name)}) with ${JSON.stringify(params.text)}` }
    })
  } catch (err) {
    return errorResult(err)
  }
}

/** browser_screenshot: PNG первой вкладки — image block + подпись. */
export async function browserScreenshot(): Promise<BrowserToolResult> {
  try {
    return await runWithSession(async (s) => {
      const shot = await s.conn.send('Page.captureScreenshot', { format: 'png' }, s.sessionId)
      const data = shot['data']
      if (typeof data !== 'string' || data.length === 0) {
        throw new Error('Screenshot failed — empty capture data.')
      }
      const evaluated = await s.conn.send(
        'Runtime.evaluate',
        { expression: 'JSON.stringify({ title: document.title, url: location.href })', returnByValue: true },
        s.sessionId
      )
      const value = (evaluated['result'] as { value?: unknown } | undefined)?.['value']
      let title = ''
      let url = ''
      if (typeof value === 'string') {
        try {
          const parsed = JSON.parse(value) as { title?: unknown; url?: unknown }
          if (typeof parsed.title === 'string') title = parsed.title
          if (typeof parsed.url === 'string') url = parsed.url
        } catch {
          // не JSON — оставляем пустые
        }
      }
      return {
        text: `Screenshot of "${title || '(untitled)'}" — ${url || '(no url)'}`,
        images: [{ data, mimeType: 'image/png' }]
      }
    })
  } catch (err) {
    return errorResult(err)
  }
}
