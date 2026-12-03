import { afterAll, afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { Socket } from 'node:net'
import { WsConnection, wsAcceptKey } from '../src/main/remote/ws'
import {
  browserClick,
  browserFill,
  browserNavigate,
  browserScreenshot,
  browserSnapshot,
  resetBrowserConnection
} from '../resources/browser/lib/tools'

/** Тулы расширения браузера против фейк-CDP: HTTP /json/version + /json/list и
 *  browser-endpoint WS (Target.attachToTarget flatten → сессионные команды). */

interface Command {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

interface FakePage {
  id: string
  title: string
  url: string
  active?: boolean
}

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

const AX_NODES = [
  { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Example' }, childIds: ['2', '3', '4'] },
  {
    nodeId: '2',
    role: { value: 'heading' },
    name: { value: 'Hello' },
    properties: [{ name: 'level', value: { value: 1 } }],
    backendDOMNodeId: 101,
    childIds: []
  },
  {
    nodeId: '3',
    role: { value: 'link' },
    name: { value: 'More' },
    properties: [{ name: 'url', value: { value: 'https://example.com/more' } }],
    backendDOMNodeId: 102,
    childIds: []
  },
  {
    nodeId: '4',
    role: { value: 'textbox' },
    name: { value: 'Search' },
    backendDOMNodeId: 103,
    childIds: []
  }
]

interface FakeCdp {
  server: http.Server
  port: number
  commands: Command[]
}

const servers: http.Server[] = []

function startFakeCdp(options?: { empty?: boolean; pages?: FakePage[] }): Promise<FakeCdp> {
  const commands: Command[] = []
  let ws: WsConnection | null = null
  const pages: Array<Record<string, unknown>> = options?.empty
    ? []
    : (options?.pages ?? [{ id: 'target-1', title: 'Example', url: 'https://example.com/' }]).map((page) => ({
        type: 'page',
        id: page.id,
        title: page.title,
        url: page.url,
        ...(page.active === undefined ? {} : { piwrightActive: page.active })
      }))
  const sessions = new Map<string, { title: string; url: string }>()
  const emit = (method: string, params: Record<string, unknown>, sessionId?: string): void => {
    ws?.send(JSON.stringify(sessionId === undefined ? { method, params } : { method, params, sessionId }))
  }
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    if (path === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          Browser: 'PiWright/test',
          'Protocol-Version': '1.3',
          webSocketDebuggerUrl: `ws://localhost:${(server.address() as { port: number }).port}/devtools/browser/test-uuid`
        })
      )
      return
    }
    if (path === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(pages))
      return
    }
    if (path === '/json/new') {
      const url = new URL(req.url ?? '/', 'http://localhost').searchParams.get('url') ?? 'about:blank'
      pages.push({ id: `target-${pages.length + 1}`, type: 'page', title: '', url })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(pages[pages.length - 1]))
      return
    }
    res.writeHead(404).end()
  })
  server.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key']
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAcceptKey(String(key))}\r\n\r\n`
    )
    ws = new WsConnection(
      1,
      socket as Socket,
      (text) => {
      const message = JSON.parse(text) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }
      commands.push({ method: message.method, params: message.params ?? {}, sessionId: message.sessionId })
      const sessionId = message.sessionId
      const respond = (result: unknown): void => {
        ws?.send(JSON.stringify(sessionId === undefined ? { id: message.id, result } : { id: message.id, result, sessionId }))
      }
      switch (message.method) {
        case 'Target.attachToTarget': {
          const targetId = String(message.params?.['targetId'] ?? '')
          const attached = targetId === 'target-1' || targetId.length === 0 ? 's1' : `s-${targetId}`
          const page = pages.find((entry) => entry['id'] === targetId)
          sessions.set(attached, {
            title: typeof page?.['title'] === 'string' ? page['title'] : '',
            url: typeof page?.['url'] === 'string' ? page['url'] : ''
          })
          respond({ sessionId: attached })
          return
        }
        case 'Page.navigate': {
          respond({ frameId: 'f1' })
          setTimeout(() => emit('Page.loadEventFired', { frameId: 'f1' }, sessionId ?? 's1'), 0)
          return
        }
        case 'Runtime.evaluate': {
          const info = sessions.get(sessionId ?? 's1')
          const titled = info !== undefined && info.title.length > 0
          respond({
            result: {
              value: JSON.stringify({
                title: titled ? info.title : 'Example',
                url: titled ? info.url : 'https://example.com/'
              })
            }
          })
          return
        }
        case 'Accessibility.getFullAXTree':
          respond({ nodes: AX_NODES })
          return
        case 'DOM.enable':
        case 'Accessibility.enable':
        case 'Overlay.enable':
        case 'Overlay.highlightNode':
        case 'Overlay.hideHighlight':
        case 'DOM.scrollIntoViewIfNeeded':
        case 'Runtime.callFunctionOn':
        case 'Input.insertText':
        case 'Input.dispatchMouseEvent':
          respond({})
          return
        case 'DOM.getContentQuads':
          respond({ quads: [[0, 0, 10, 0, 10, 10, 0, 10]] })
          return
        case 'DOM.resolveNode':
          respond({ object: { objectId: 'obj-1' } })
          return
        case 'Page.captureScreenshot':
          respond({ data: PNG_1PX.toString('base64') })
          return
        default:
          ws?.send(
            JSON.stringify(
              sessionId === undefined
                ? { id: message.id, error: { code: -32601, message: `Not supported: ${message.method}` } }
                : { id: message.id, error: { code: -32601, message: `Not supported: ${message.method}` }, sessionId }
            )
          )
      }
    }, () => {})
    void head
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as { port: number }).port, commands })
    })
  })
}

async function withFakeCdp(options?: { empty?: boolean; pages?: FakePage[] }): Promise<FakeCdp> {
  const fake = await startFakeCdp(options)
  servers.push(fake.server)
  process.env['PIWRIGHT_BROWSER_CDP'] = `localhost:${fake.port}`
  resetBrowserConnection()
  return fake
}

afterEach(() => {
  resetBrowserConnection()
  delete process.env['PIWRIGHT_BROWSER_CDP']
})

afterAll(() => {
  for (const server of servers) server.close()
})

describe('browser tools against fake CDP', () => {
  it('browser_navigate opens a url and reports the title', async () => {
    const fake = await withFakeCdp()
    const result = await browserNavigate({ url: 'https://example.com/page' })
    expect(result.text).toContain('Navigated to https://example.com/')
    expect(result.text).toContain('Title: Example')
    const navigate = fake.commands.find((c) => c.method === 'Page.navigate')
    expect(navigate?.params['url']).toBe('https://example.com/page')
  })

  it('browser_snapshot renders the a11y tree with refs', async () => {
    await withFakeCdp()
    const result = await browserSnapshot()
    expect(result.text).toContain('Tab: Example — https://example.com/')
    expect(result.text).toContain('- heading "Hello" [level=1] [ref=e2]')
    expect(result.text).toContain('- link "More" url=https://example.com/more [ref=e3]')
    expect(result.text).toContain('- textbox "Search" [ref=e4]')
    expect(result.details?.['refCount']).toBe(4)
  })

  it('browser_click resolves the ref to coordinates and dispatches the click', async () => {
    const fake = await withFakeCdp()
    await browserSnapshot()
    const result = await browserClick({ ref: 'e3' })
    expect(result.text).toContain('Clicked e3 (link "More")')
    const quads = fake.commands.find((c) => c.method === 'DOM.getContentQuads')
    expect(quads?.params['backendNodeId']).toBe(102)
    const pressed = fake.commands.filter((c) => c.method === 'Input.dispatchMouseEvent')
    expect(pressed).toHaveLength(2)
    expect(pressed[0].params).toMatchObject({ type: 'mousePressed', x: 5, y: 5, button: 'left', clickCount: 1 })
    expect(pressed[1].params['type']).toBe('mouseReleased')
    const highlightAt = fake.commands.findIndex((c) => c.method === 'Overlay.highlightNode')
    const pressAt = fake.commands.findIndex((c) => c.method === 'Input.dispatchMouseEvent')
    expect(highlightAt).toBeGreaterThan(-1)
    expect(highlightAt).toBeLessThan(pressAt)
    expect(fake.commands[highlightAt]?.params['backendNodeId']).toBe(102)
    expect(fake.commands[highlightAt]?.params['highlightConfig']).toMatchObject({
      contentColor: { r: 255, g: 180, b: 40, a: 0.55 },
      showInfo: false
    })
    await expect.poll(() => fake.commands.some((c) => c.method === 'Overlay.hideHighlight'), { timeout: 3000 }).toBe(true)
    const hideAt = fake.commands.findIndex((c) => c.method === 'Overlay.hideHighlight')
    expect(hideAt).toBeGreaterThan(pressAt)
  })

  it('browser_click fails for an unknown ref without touching CDP', async () => {
    const fake = await withFakeCdp()
    const result = await browserClick({ ref: 'e999' })
    expect(result.text).toContain('Unknown ref e999')
    expect(fake.commands.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false)
  })

  it('browser_fill focuses the element and inserts text', async () => {
    const fake = await withFakeCdp()
    await browserSnapshot()
    const result = await browserFill({ ref: 'e4', text: 'query' })
    expect(result.text).toContain('Filled e4 (textbox "Search") with "query"')
    const resolve = fake.commands.find((c) => c.method === 'DOM.resolveNode')
    expect(resolve?.params['backendNodeId']).toBe(103)
    expect(fake.commands.some((c) => c.method === 'Runtime.callFunctionOn')).toBe(true)
    const call = fake.commands.find((c) => c.method === 'Runtime.callFunctionOn')
    expect((call?.params['arguments'] as { value: string }[] | undefined)?.[0]?.value).toBe('query')
  })

  it('browser_screenshot returns a png image block', async () => {
    await withFakeCdp()
    const result = await browserScreenshot()
    expect(result.text).toContain('Screenshot of "Example"')
    expect(result.images).toHaveLength(1)
    expect(result.images?.[0].mimeType).toBe('image/png')
    expect(Buffer.from(result.images?.[0].data ?? '', 'base64').equals(PNG_1PX)).toBe(true)
  })

  it('tools report a helpful error when the endpoint is not set', async () => {
    delete process.env['PIWRIGHT_BROWSER_CDP']
    resetBrowserConnection()
    const result = await browserSnapshot()
    expect(result.text).toContain('PIWRIGHT_BROWSER_CDP is not set')
  })

  it('tools auto-create a tab when the proxy has no pages', async () => {
    const fake = await withFakeCdp({ empty: true })
    const result = await browserNavigate({ url: 'https://example.com/late' })
    expect(result.text).toContain('Title: Example')
    expect(fake.commands.find((c) => c.method === 'Page.navigate')?.params['url']).toBe('https://example.com/late')
  })

  const twoPages: FakePage[] = [
    { id: 'target-1', title: 'Example', url: 'https://example.com/' },
    { id: 'target-2', title: 'Other', url: 'https://other.test/' }
  ]

  it('browser_snapshot lists tabs and snapshots the requested one', async () => {
    const fake = await withFakeCdp({ pages: twoPages })
    const result = await browserSnapshot({ tab: '2' })
    expect(result.text).toContain('Tab: Other — https://other.test/')
    expect(result.text).toContain('[1] Example — https://example.com/ id=target-1')
    expect(result.text).toContain('[2] Other — https://other.test/ id=target-2 ← this snapshot')
    expect(result.details?.['tabId']).toBe('target-2')
    expect(result.details?.['tabIndex']).toBe(2)
    const tree = fake.commands.find((c) => c.method === 'Accessibility.getFullAXTree')
    expect(tree?.sessionId).toBe('s-target-2')
  })

  it('browser tools honor tab id and leave the omitted-tab call on the first page', async () => {
    const fake = await withFakeCdp({ pages: twoPages })
    await browserNavigate({ url: 'https://example.com/first' })
    await browserNavigate({ url: 'https://other.test/second', tab: 'target-2' })
    await browserSnapshot({ tab: 'target-2' })
    const click = await browserClick({ ref: 'e3', tab: 'target-2' })
    const fill = await browserFill({ ref: 'e4', text: 'q', tab: '2' })
    const shot = await browserScreenshot({ tab: 'target-2' })
    const navigates = fake.commands.filter((c) => c.method === 'Page.navigate')
    expect(navigates[0]?.sessionId).toBe('s1')
    expect(navigates[0]?.params['url']).toBe('https://example.com/first')
    expect(navigates[1]?.sessionId).toBe('s-target-2')
    expect(navigates[1]?.params['url']).toBe('https://other.test/second')
    expect(click.text).toContain('id=target-2')
    expect(fake.commands.filter((c) => c.method === 'Input.dispatchMouseEvent').every((c) => c.sessionId === 's-target-2')).toBe(true)
    expect(fill.text).toContain('id=target-2')
    expect(fake.commands.find((c) => c.method === 'DOM.resolveNode')?.sessionId).toBe('s-target-2')
    expect(shot.text).toContain('Screenshot of "Other"')
    expect(fake.commands.find((c) => c.method === 'Page.captureScreenshot')?.sessionId).toBe('s-target-2')
  })

  it('browser_click on a background tab uses element.click and skips mouse input', async () => {
    const fake = await withFakeCdp({
      pages: [
        { id: 'target-1', title: 'Example', url: 'https://example.com/', active: true },
        { id: 'target-2', title: 'Other', url: 'https://other.test/', active: false }
      ]
    })
    await browserSnapshot({ tab: '2' })
    const result = await browserClick({ ref: 'e3', tab: '2' })
    expect(result.text).toContain('Clicked e3 (link "More")')
    expect(result.text).toContain('id=target-2')
    expect(fake.commands.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false)
    expect(fake.commands.some((c) => c.method === 'Overlay.highlightNode')).toBe(false)
    const call = fake.commands.find((c) => c.method === 'Runtime.callFunctionOn')
    expect(call?.sessionId).toBe('s-target-2')
    expect(String(call?.params['functionDeclaration'])).toContain('this.click')
    await browserSnapshot()
    const shown = await browserClick({ ref: 'e3' })
    expect(shown.text).toContain('id=target-1')
    expect(fake.commands.some((c) => c.method === 'Input.dispatchMouseEvent' && c.sessionId === 's1')).toBe(true)
  })

  it('browser_click rejects a ref snapshotted on another tab without DOM or input CDP', async () => {
    const fake = await withFakeCdp({ pages: twoPages })
    await browserSnapshot()
    const result = await browserClick({ ref: 'e3', tab: '2' })
    expect(result.text).toContain('Ref e3 belongs to tab [1] id=target-1')
    expect(result.text).toContain('not tab [2] id=target-2')
    expect(fake.commands.some((c) => c.method === 'DOM.getContentQuads' || c.method === 'Input.dispatchMouseEvent' || c.method === 'DOM.resolveNode')).toBe(false)
  })

  it('browser_navigate reports an unknown tab before attaching', async () => {
    const fake = await withFakeCdp({ pages: twoPages })
    const result = await browserNavigate({ url: 'https://example.com/nope', tab: '9' })
    expect(result.text).toContain('Unknown tab "9"')
    expect(result.text).toContain('id=target-1')
    expect(fake.commands.some((c) => c.method === 'Target.attachToTarget' || c.method === 'Page.navigate')).toBe(false)
  })
})
