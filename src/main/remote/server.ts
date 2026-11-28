/** HTTP + WebSocket сервер для телефона. Слушает LAN (0.0.0.0), отдаёт страницу входа и статику
 *  (вшита ?raw-импортами), апгрейдит любой Upgrade в WebSocket. Порт `RemoteWebServer.kt`;
 *  вместо ручного HTTP-парсинга — node:http, WebSocket остался ручным (ws.ts). */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { readFile, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { optionalElectron } from '../electron-optional'
import { createServer as createNetServer } from 'node:net'
import type { AddressInfo, Socket as NetSocket } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { UiLanguage } from '../../shared/ipc-contracts'
import type { RemoteAuth } from './auth'
import type { RpcUpgradeHandler } from './rpc-ws'
import type { RemoteSocket } from './ws'
import { WsConnection, wsAcceptKey } from './ws'

import indexHtml from '../../../resources/remote/index.html?raw'
import appJs from '../../../resources/remote/app.js?raw'
import styleCss from '../../../resources/remote/style.css?raw'

const COOKIE_NAME = 'pi_remote'

/** Иконка вкладки: в упакованном приложении — из ресурсов, иначе из build/ (dev, headless). */
function iconPath(): string {
  const app = optionalElectron()?.app
  return app?.isPackaged ? join(process.resourcesPath, 'icon.ico') : join(__dirname, '../../build/icon.ico')
}

export interface RemoteWebServerListener {
  onOpen(socket: RemoteSocket): void
  onText(socket: RemoteSocket, text: string): void
  onClose(socket: RemoteSocket): void
}

export interface LanCandidate {
  name: string
  address: string
}

/** Результат попытки поднять сервер: код ошибки node (EADDRINUSE, EACCES) либо её текст. */
export interface RemoteStartResult {
  ok: boolean
  error: string | null
}

/** IPv4 site-local адреса хоста — кандидаты URL для телефона. */
export function lanCandidates(): [string, string][] {
  const result: [string, string][] = []
  const interfaces = networkInterfaces()
  for (const [name, addrs] of Object.entries(interfaces)) {
    for (const addr of addrs ?? []) {
      if (addr.family === 'IPv4' && addr.internal === false) result.push([name, addr.address])
    }
  }
  return result
}

/** Занят ли порт для бинда на 0.0.0.0 (так слушает remote-мост) — пробный listen. */
export function isPortBusy(port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createNetServer()
    let settled = false
    const done = (busy: boolean): void => {
      if (settled) return
      settled = true
      server.close()
      resolve(busy)
    }
    const timer = setTimeout(() => done(true), timeoutMs)
    timer.unref()
    server.once('error', () => {
      clearTimeout(timer)
      done(true)
    })
    server.listen(port, '0.0.0.0', () => {
      clearTimeout(timer)
      done(false)
    })
  })
}

function cookieToken(req: IncomingMessage): string | null {
  const header = req.headers.cookie
  if (header === undefined) return null
  for (const pair of header.split(';')) {
    const trimmed = pair.trim()
    if (trimmed.startsWith(`${COOKIE_NAME}=`)) return trimmed.slice(COOKIE_NAME.length + 1)
  }
  return null
}

/** CSRF/DNS-rebinding защита для браузерных запросов с телом или апгрейдом (POST /login, WS):
 *  присутствующий Origin должен совпадать с Host (или первым X-Forwarded-Host за reverse proxy).
 *  Вне браузера (curl, RPC-клиенты) Origin нет — пропускаем; куки всё равно нет. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (origin === undefined) return true
  const rawForwarded = req.headers['x-forwarded-host']
  const firstForwarded = Array.isArray(rawForwarded) ? rawForwarded[0] : rawForwarded
  const host = firstForwarded?.split(',')[0]?.trim() || req.headers.host
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

function writeHttp(res: ServerResponse, status: number, contentType: string, body: string): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    Connection: 'close'
  })
  res.end(body)
}

function writeRedirect(res: ServerResponse, location: string, cookieTokenValue: string | null, secure = false): void {
  const headers: Record<string, string> = { Location: location, Connection: 'close' }
  if (cookieTokenValue !== null) {
    headers['Set-Cookie'] =
      `${COOKIE_NAME}=${cookieTokenValue}; HttpOnly; SameSite=Strict; Path=/${secure ? '; Secure' : ''}`
  }
  res.writeHead(303, headers)
  res.end()
}

const LOGIN_TEXT: Record<UiLanguage, { title: string; hint: string; submit: string; error: string }> = {
  en: {
    title: 'PiWright remote — sign in',
    hint: 'Enter the PIN from PiWright settings (Notifications → Remote).',
    submit: 'Sign in',
    error: 'Wrong PIN or too many attempts.'
  },
  ru: {
    title: 'PiWright remote — вход',
    hint: 'Введи PIN из настроек PiWright (Notifications → Remote).',
    submit: 'Войти',
    error: 'Неверный PIN или слишком много попыток.'
  }
}

function loginPage(error: boolean, lang: UiLanguage): string {
  const text = LOGIN_TEXT[lang] ?? LOGIN_TEXT.en
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${text.title}</title>
<link rel="icon" href="/icon.ico">
<style>
  :root{color-scheme:dark}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
       background:#101014;color:#e6e8ea;font:15px/1.5 -apple-system,"Segoe UI",Roboto,sans-serif}
  form{width:min(340px,88vw);background:#17171c;border:1px solid #2a2a33;border-radius:14px;
       padding:22px 20px;box-shadow:0 12px 40px rgba(0,0,0,.45)}
  h1{font-size:16px;margin:0 0 4px;font-weight:650}
  p{color:#9aa0a4;margin:0 0 16px;font-size:13px}
  input{width:100%;box-sizing:border-box;background:#101014;border:1px solid #2a2a33;border-radius:9px;
        padding:12px 14px;color:#e6e8ea;font:600 20px/1 ui-monospace,monospace;letter-spacing:.18em;text-align:center}
  button{margin-top:12px;width:100%;padding:12px;border:0;border-radius:9px;background:#3f7fbf;color:#fff;
         font:600 14px/1 inherit}
  .err{color:#e07a72;font-size:13px;margin:10px 0 0}
</style></head><body>
<form method="post" action="/login">
  <h1>PiWright remote</h1>
  <p>${text.hint}</p>
  <input name="pin" inputmode="numeric" autocomplete="one-time-code" autofocus maxlength="7" placeholder="000 000">
  <button type="submit">${text.submit}</button>
  ${error ? `<div class="err">${text.error}</div>` : ''}
</form></body></html>`
}

function parseForm(body: string): Map<string, string> {
  const result = new Map<string, string>()
  for (const pair of body.split('&')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    result.set(decodeURIComponent(pair.slice(0, eq)), decodeURIComponent(pair.slice(eq + 1)))
  }
  return result
}

function mimeTypeFor(name: string): string {
  if (name.endsWith('.js') || name.endsWith('.mjs')) return 'text/javascript; charset=utf-8'
  if (name.endsWith('.css')) return 'text/css; charset=utf-8'
  if (name.endsWith('.html')) return 'text/html; charset=utf-8'
  if (name.endsWith('.json') || name.endsWith('.map')) return 'application/json; charset=utf-8'
  if (name.endsWith('.svg')) return 'image/svg+xml'
  if (name.endsWith('.png')) return 'image/png'
  if (name.endsWith('.ico')) return 'image/x-icon'
  if (name.endsWith('.woff2')) return 'font/woff2'
  if (name.endsWith('.woff')) return 'font/woff'
  if (name.endsWith('.ttf')) return 'font/ttf'
  if (name.endsWith('.wasm')) return 'application/wasm'
  if (name.endsWith('.txt')) return 'text/plain; charset=utf-8'
  return 'application/octet-stream'
}

export class RemoteWebServer {
  private server: Server | HttpsServer | null = null
  private nextSeq = 1
  private stopped = false

  port = 0

  constructor(
    private readonly requestedPort: number,
    private readonly auth: RemoteAuth,
    private readonly listener: RemoteWebServerListener,
    private readonly getLanguage: () => UiLanguage = () => 'en',
    private readonly rpcUpgrade?: RpcUpgradeHandler,
    /** Статический корень SPA (веб-режим): отдаётся вместо вшитого телефонного UI.
     *  Путь '/' и неизвестные пути без расширения → index.html (SPA-роутинг). */
    private readonly staticRoot?: string,
    /** Интерфейс привязки: телефонный мост слушает LAN, headless по умолчанию — localhost. */
    private readonly bindHost: string = '0.0.0.0',
    /** TLS (веб-режим для LAN): задан — сервер говорит HTTPS, cookie получает Secure. */
    private readonly tls?: { cert: Buffer; key: Buffer }
  ) {}

  async start(): Promise<RemoteStartResult> {
    const handler = (req: IncomingMessage, res: ServerResponse): void => {
      void this.handleRequest(req, res).catch(() => {
        try {
          res.destroy()
        } catch {
          // соединение уже закрыто
        }
      })
    }
    const server =
      this.tls !== undefined
        ? createHttpsServer({ cert: this.tls.cert, key: this.tls.key }, handler)
        : createServer(handler)
    server.on('upgrade', (req, socket) => this.handleUpgrade(req, socket as NetSocket))
    server.on('clientError', (_err, socket) => socket.destroy())
    return await new Promise<RemoteStartResult>((resolve) => {
      const once = (error: unknown): void => {
        server.removeListener('error', once)
        const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
        resolve({ ok: false, error: code ?? String(error) })
      }
      server.once('error', once)
      server.listen(this.requestedPort, this.bindHost, () => {
        server.removeListener('error', once)
        const address = server.address() as AddressInfo
        this.port = address.port
        this.server = server
        this.stopped = false
        resolve({ ok: true, error: null })
      })
    })
  }

  stop(): void {
    this.stopped = true
    this.server?.close()
    this.server = null
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0]
    if (path === '/login' && req.method === 'GET') {
      const error = (req.url ?? '').includes('e=1')
      writeHttp(res, 200, 'text/html; charset=utf-8', loginPage(error, this.getLanguage()))
      return
    }
    if (path === '/login' && req.method === 'POST') {
      if (!sameOrigin(req)) {
        writeHttp(res, 403, 'text/plain', 'Forbidden')
        return
      }
      const body = await readBody(req)
      const pin = parseForm(body).get('pin') ?? ''
      const peer = req.socket.remoteAddress ?? '?'
      if (this.auth.isLocked(peer)) {
        writeHttp(res, 429, 'text/html; charset=utf-8', loginPage(true, this.getLanguage()))
        return
      }
      if (this.auth.checkPin(pin)) {
        this.auth.clearFailures(peer)
        writeRedirect(res, '/', this.auth.newBrowserSession(), this.tls !== undefined)
        return
      }
      this.auth.noteFailure(peer)
      writeRedirect(res, '/login?e=1', null)
      return
    }
    if (path === '/icon.ico') {
      try {
        const icon = await readFile(iconPath())
        res.writeHead(200, {
          'Content-Type': 'image/x-icon',
          'Content-Length': icon.length,
          'Cache-Control': 'no-store',
          Connection: 'close'
        })
        res.end(icon)
      } catch {
        writeHttp(res, 404, 'text/plain', 'Not found')
      }
      return
    }
    if (!this.auth.isAuthorized(cookieToken(req))) {
      writeRedirect(res, '/login', null)
      return
    }
    if (this.staticRoot !== undefined) {
      await this.serveStatic(path, res)
      return
    }
    const lang = this.getLanguage()
    const resource =
      path === '/' || path === '/index.html'
        ? indexHtml.replace('<html lang="en">', `<html lang="${lang}">`)
        : path === '/app.js'
          ? appJs
          : path === '/style.css'
            ? styleCss
            : null
    if (resource === null) {
      writeHttp(res, 404, 'text/plain', 'Not found')
      return
    }
    // '/' не матчится по расширению и падал в application/octet-stream — браузер скачивал страницу вместо рендера.
    writeHttp(res, 200, mimeTypeFor(path === '/' ? '/index.html' : path), resource)
  }

  /** Статика SPA (веб-режим): защита от выхода за корень, index.html для '/' и без расширения. */
  private async serveStatic(path: string, res: ServerResponse): Promise<void> {
    const root = resolve(this.staticRoot ?? '.')
    const relative = path === '/' || path === '/index.html' ? 'index.html' : decodeURIComponent(path.slice(1))
    let target = resolve(root, relative)
    if (target !== root && !target.startsWith(root + sep)) {
      writeHttp(res, 404, 'text/plain', 'Not found')
      return
    }
    try {
      const info = await stat(target)
      if (info.isDirectory()) target = join(target, 'index.html')
    } catch {
      // не файл и не каталог — SPA-фолбэк ниже
    }
    if (!target.startsWith(root + sep)) {
      writeHttp(res, 404, 'text/plain', 'Not found')
      return
    }
    try {
      const body = await readFile(target)
      const isHtml = target.endsWith('.html')
      res.writeHead(200, {
        'Content-Type': mimeTypeFor(target),
        'Content-Length': body.length,
        'Cache-Control': isHtml ? 'no-store' : 'public, max-age=3600',
        Connection: 'close'
      })
      res.end(body)
    } catch {
      // Неизвестный путь без расширения — SPA-роутинг отдаёт index.html.
      if (!relative.includes('.')) {
        try {
          const index = await readFile(join(root, 'index.html'))
          writeHttp(res, 200, 'text/html; charset=utf-8', index.toString('utf8'))
          return
        } catch {
          // нет и index.html — 404
        }
      }
      writeHttp(res, 404, 'text/plain', 'Not found')
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: NetSocket): void {
    if (this.stopped) {
      socket.destroy()
      return
    }
    if (!sameOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    if (!this.auth.isAuthorized(cookieToken(req))) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string' || key.length === 0) {
      socket.destroy()
      return
    }
    const path = (req.url ?? '/').split('?')[0]
    if (path === '/rpc' && this.rpcUpgrade !== undefined) {
      acceptUpgrade(socket, key)
      this.rpcUpgrade(req, socket)
      return
    }
    if (this.staticRoot !== undefined) {
      // Веб-режим обслуживает только RPC-транспорт — прочие апгрейды не нужны.
      socket.destroy()
      return
    }
    acceptUpgrade(socket, key)
    const connection = new WsConnection(
      this.nextSeq++,
      socket,
      (text) => this.listener.onText(connection, text),
      () => this.listener.onClose(connection)
    )
    this.listener.onOpen(connection)
  }
}

function acceptUpgrade(socket: NetSocket, key: string): void {
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`
  )
}

async function readBody(req: IncomingMessage): Promise<string> {
  const length = Number(req.headers['content-length'] ?? 0)
  if (!Number.isFinite(length) || length <= 0 || length > 1024 * 1024) return ''
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > length) break
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}
