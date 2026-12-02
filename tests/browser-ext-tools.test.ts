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

function startFakeCdp(options?: { empty?: boolean }): Promise<FakeCdp> {
  const commands: Command[] = []
  let ws: WsConnection | null = null
  const pages: Array<Record<string, unknown>> = options?.empty
    ? []
    : [{ id: 'target-1', type: 'page', title: 'Example', url: 'https://example.com/' }]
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
      commands.push({ method: message.method, params: message.params ?? {} })
      const sessionId = message.sessionId
      const respond = (result: unknown): void => {
        ws?.send(JSON.stringify(sessionId === undefined ? { id: message.id, result } : { id: message.id, result, sessionId }))
      }
      switch (message.method) {
        case 'Target.attachToTarget':
          respond({ sessionId: 's1' })
          return
        case 'Page.navigate': {
          respond({ frameId: 'f1' })
          setTimeout(() => emit('Page.loadEventFired', { frameId: 'f1' }, 's1'), 0)
          return
        }
        case 'Runtime.evaluate':
          respond({ result: { value: JSON.stringify({ title: 'Example', url: 'https://example.com/' }) } })
          return
        case 'Accessibility.getFullAXTree':
          respond({ nodes: AX_NODES })
          return
        case 'DOM.enable':
        case 'Accessibility.enable':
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

async function withFakeCdp(options?: { empty?: boolean }): Promise<FakeCdp> {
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
})
