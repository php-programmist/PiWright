/** Минимальный CDP-клиент для расширения браузера: WS-клиент RFC 6455 поверх node:net
 *  (без зависимостей и без global WebSocket — pi может работать на Node 20) + JSON-протокол
 *  CDP поверх browser-endpoint прокси PiWright (Target.attachToTarget flatten → sessionId).
 *  Не зависит от pi — тесты гоняют его против фейк-CDP-сервера напрямую. */
import { connect, type Socket } from 'node:net'
import { randomBytes } from 'node:crypto'

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024

type EventHandler = (method: string, params: Record<string, unknown>, sessionId: string | null) => void

interface Pending {
  resolve: (value: Record<string, unknown>) => void
  reject: (err: Error) => void
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4)
  const head: number[] = [0x80 | opcode]
  if (payload.length < 126) {
    head.push(0x80 | payload.length)
  } else if (payload.length <= 0xffff) {
    head.push(0x80 | 126, payload.length >> 8, payload.length & 0xff)
  } else {
    head.push(0x80 | 127)
    for (let shift = 56; shift >= 0; shift -= 8) head.push((payload.length / 2 ** shift) & 0xff)
  }
  const masked = Buffer.from(payload)
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4]
  return Buffer.concat([Buffer.from(head), Buffer.from(mask), masked])
}

/** WS-клиент: рукопожатие через http-запрос с Upgrade, клиентские кадры — маскированные. */
class WsClient {
  private socket: Socket
  private buffer: Buffer = Buffer.alloc(0)
  private fragments: Buffer[] = []
  private closed = false
  private messageHandler: ((text: string) => void) | null = null
  private closeHandler: (() => void) | null = null

  private constructor(socket: Socket) {
    this.socket = socket
    socket.on('data', (chunk: Buffer) => this.consume(chunk))
    socket.on('error', () => this.close())
    socket.on('close', () => this.close())
  }

  /** Подключается к `ws://host:port/path`; резолвится после 101. */
  static connect(url: string): Promise<WsClient> {
    const parsed = new URL(url)
    const port = Number(parsed.port || 80)
    const host = parsed.hostname === 'localhost' ? '127.0.0.1' : parsed.hostname
    const key = randomBytes(16).toString('base64')
    return new Promise((resolve, reject) => {
      const socket = connect({ host, port })
      let buffer = Buffer.alloc(0)
      let done = false
      const fail = (err: Error): void => {
        if (done) return
        done = true
        socket.destroy()
        reject(err)
      }
      socket.setTimeout(10000, () => fail(new Error(`WebSocket connect timeout: ${url}`)))
      socket.on('error', (err: Error) => fail(err))
      socket.on('connect', () => {
        socket.write(
          `GET ${parsed.pathname}${parsed.search} HTTP/1.1\r\n` +
            `Host: ${parsed.host}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Key: ${key}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n'
        )
      })
      socket.on('data', (chunk: Buffer) => {
        if (done) return
        buffer = Buffer.concat([buffer, chunk])
        const sep = buffer.indexOf('\r\n\r\n')
        if (sep === -1) return
        const status = (buffer.subarray(0, sep).toString('latin1').split('\r\n')[0] ?? '').trim()
        if (!status.includes(' 101 ')) {
          fail(new Error(`WebSocket handshake failed: ${status}`))
          return
        }
        done = true
        socket.setTimeout(0)
        socket.removeAllListeners('data')
        socket.removeAllListeners('error')
        socket.removeAllListeners('timeout')
        const client = new WsClient(socket)
        const rest = buffer.subarray(sep + 4)
        if (rest.length > 0) client.consume(rest)
        resolve(client)
      })
    })
  }

  onMessage(handler: (text: string) => void): void {
    this.messageHandler = handler
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler
  }

  send(text: string): void {
    if (this.closed) throw new Error('WebSocket is closed')
    this.socket.write(encodeClientFrame(0x1, Buffer.from(text, 'utf8')))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.socket.write(encodeClientFrame(0x8, Buffer.alloc(0)))
    } catch {
      // сокет уже мёртв
    }
    this.socket.destroy()
    this.closeHandler?.()
  }

  private consume(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    for (;;) {
      const frame = this.readFrame()
      if (frame === null) return
      this.deliver(frame)
      if (this.closed) return
    }
  }

  private readFrame(): { opcode: number; payload: Buffer; fin: boolean } | null {
    const buf = this.buffer
    if (buf.length < 2) return null
    const b0 = buf[0]
    const b1 = buf[1]
    const fin = (b0 & 0x80) !== 0
    const opcode = b0 & 0x0f
    let length = b1 & 0x7f
    let offset = 2
    if (length === 126) {
      if (buf.length < offset + 2) return null
      length = buf.readUInt16BE(offset)
      offset += 2
    } else if (length === 127) {
      if (buf.length < offset + 8) return null
      length = Number(buf.readBigUInt64BE(offset))
      offset += 8
    }
    if (length > MAX_MESSAGE_BYTES) {
      this.close()
      return null
    }
    if (buf.length < offset + length) return null
    const payload = Buffer.from(buf.subarray(offset, offset + length))
    this.buffer = buf.subarray(offset + length)
    return { opcode, payload, fin }
  }

  private pushFragment(payload: Buffer, fin: boolean): void {
    this.fragments.push(payload)
    let total = 0
    for (const part of this.fragments) total += part.length
    if (total > MAX_MESSAGE_BYTES) {
      this.close()
      return
    }
    if (!fin) return
    const text = Buffer.concat(this.fragments).toString('utf8')
    this.fragments = []
    this.messageHandler?.(text)
  }

  private deliver(frame: { opcode: number; payload: Buffer; fin: boolean }): void {
    switch (frame.opcode) {
      case 0x0:
        this.pushFragment(frame.payload, frame.fin)
        return
      case 0x1:
        if (frame.fin) {
          this.messageHandler?.(frame.payload.toString('utf8'))
          return
        }
        this.pushFragment(frame.payload, false)
        return
      case 0x8:
        this.close()
        return
      case 0x9:
        try {
          this.socket.write(encodeClientFrame(0xa, frame.payload))
        } catch {
          // сокет уже мёртв
        }
        return
      default:
        return
    }
  }
}

export interface CdpPageInfo {
  id: string
  title: string
  url: string
  /** false — tab view is not attached to the window. Absent when the proxy has no such flag. */
  active?: boolean
}

/** CDP-соединение с browser-endpoint прокси: JSON-RPC + события, сессии flatten. */
export class CdpConnection {
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private eventHandler: EventHandler | null = null
  private readonly ws: WsClient

  private constructor(ws: WsClient) {
    this.ws = ws
    ws.onMessage((text) => this.onText(text))
    ws.onClose(() => this.failAll(new Error('CDP connection closed')))
  }

  /** HTTP /json/version → webSocketDebuggerUrl → WS. */
  static async connect(endpoint: string): Promise<CdpConnection> {
    const version = await jsonHttp(`http://${endpoint}/json/version`)
    const wsUrl = version['webSocketDebuggerUrl']
    if (typeof wsUrl !== 'string' || wsUrl.length === 0) throw new Error('No webSocketDebuggerUrl in /json/version')
    return new CdpConnection(await WsClient.connect(wsUrl))
  }

  onEvent(handler: EventHandler): void {
    this.eventHandler = handler
  }

  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> {
    const id = this.nextId++
    const message: Record<string, unknown> = { id, method, params: params ?? {} }
    if (sessionId !== undefined) message['sessionId'] = sessionId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.ws.send(JSON.stringify(message))
      } catch (err) {
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  close(): void {
    this.ws.close()
    this.failAll(new Error('CDP connection closed'))
  }

  private failAll(err: Error): void {
    for (const pending of this.pending.values()) pending.reject(err)
    this.pending.clear()
  }

  private onText(text: string): void {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(text) as Record<string, unknown>
    } catch {
      return
    }
    if (typeof message['id'] === 'number') {
      const pending = this.pending.get(message['id'])
      if (pending === undefined) return
      this.pending.delete(message['id'])
      if (message['error'] !== undefined && message['error'] !== null) {
        const err = message['error'] as { message?: unknown }
        pending.reject(new Error(typeof err.message === 'string' ? err.message : JSON.stringify(message['error'])))
      } else {
        pending.resolve((message['result'] as Record<string, unknown>) ?? {})
      }
      return
    }
    if (typeof message['method'] === 'string') {
      this.eventHandler?.(
        message['method'],
        (message['params'] as Record<string, unknown>) ?? {},
        typeof message['sessionId'] === 'string' ? message['sessionId'] : null
      )
    }
  }
}

async function jsonHttp(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
  return (await response.json()) as Record<string, unknown>
}

/** Список страниц (targets type=page) прокси. */
export async function listPages(endpoint: string): Promise<CdpPageInfo[]> {
  const list = await jsonHttp(`http://${endpoint}/json/list`)
  if (!Array.isArray(list)) return []
  return list
    .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
    .filter((entry) => entry['type'] === 'page')
    .map((entry) => ({
      id: String(entry['id'] ?? ''),
      title: String(entry['title'] ?? ''),
      url: String(entry['url'] ?? ''),
      ...(typeof entry['piwrightActive'] === 'boolean' ? { active: entry['piwrightActive'] === true } : {})
    }))
    .filter((entry) => entry.id.length > 0)
}

/** Ждёт событие на сессии (или любое) с таймаутом; предикат — по params. */
export function waitForEvent(
  conn: CdpConnection,
  method: string,
  sessionId: string | null,
  predicate: ((params: Record<string, unknown>) => boolean) | null,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      conn.onEvent(() => {})
      reject(new Error(`Timeout waiting for ${method}`))
    }, timeoutMs)
    conn.onEvent((eventMethod, params, eventSession) => {
      if (eventMethod !== method) return
      if (sessionId !== null && eventSession !== sessionId) return
      if (predicate !== null && !predicate(params)) return
      clearTimeout(timer)
      conn.onEvent(() => {})
      resolve(params)
    })
  })
}
