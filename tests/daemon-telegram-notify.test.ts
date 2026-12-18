import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connect, type Socket } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DaemonServer } from '../src/main/daemon/server'
import { daemonChannelPath, DAEMON_PROTO_VERSION } from '../src/main/daemon/protocol'
import { readDaemonToken } from '../src/main/daemon/token'
import type { PiChildProcess, PiSpawnSpec } from '../src/main/pi/backends/types'
import { FakeChild } from './helpers/fake-child'

const SPEC: PiSpawnSpec = { mode: 'native', piPath: 'pi', args: ['--mode', 'rpc'], cwd: 'C:\\proj', env: null }

function telegramFrame(id: string, text: string): string {
  const title = 'piwright:telegram:' + Buffer.from(JSON.stringify({ text }), 'utf8').toString('base64')
  return `${JSON.stringify({ type: 'extension_ui_request', id, method: 'input', title })}\n`
}

function flushIo(times = 4): Promise<void> {
  let promise = Promise.resolve()
  for (let i = 0; i < times; i++) {
    promise = promise.then(() => new Promise<void>((resolve) => setImmediate(resolve)))
  }
  return promise
}

class TestClient {
  readonly lines: Record<string, unknown>[] = []
  private buffer = ''

  constructor(readonly socket: Socket) {
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      this.buffer += chunk
      for (;;) {
        const nl = this.buffer.indexOf('\n')
        if (nl < 0) break
        const line = this.buffer.slice(0, nl)
        this.buffer = this.buffer.slice(nl + 1)
        try {
          this.lines.push(JSON.parse(line) as Record<string, unknown>)
        } catch {
          // мусор игнорируем
        }
      }
    })
  }

  send(message: Record<string, unknown>): void {
    this.socket.write(`${JSON.stringify(message)}\n`)
  }

  response(id: string): Record<string, unknown> | undefined {
    return this.lines.find((l) => l['type'] === 'response' && l['id'] === id)
  }
}

describe('daemon telegram notify', () => {
  let userDataDir: string
  let channel: string
  let server: DaemonServer
  const children: FakeChild[] = []
  const stdinChunks: string[] = []
  const clients: TestClient[] = []
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    userDataDir = mkdtempSync(join(tmpdir(), 'piwright-daemon-telegram-'))
    channel =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\piwright-daemon-telegram-${randomUUID()}`
        : daemonChannelPath(userDataDir)
    writeFileSync(join(userDataDir, 'settings.json'), JSON.stringify({ notifications: { telegram: { chatId: '42' } } }))
    children.length = 0
    stdinChunks.length = 0
    clients.length = 0
    fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) as Response)
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await server?.stop()
    for (const client of clients) client.socket.destroy()
    try {
      rmSync(userDataDir, { recursive: true, force: true })
    } catch {
      // tmp
    }
  })

  function startServer(): void {
    server = new DaemonServer({
      userDataDir,
      channelPath: channel,
      appVersion: '0.7.0',
      settingsPath: join(userDataDir, 'settings.json'),
      spawnChild: async () => {
        const child = new FakeChild()
        children.push(child)
        child.stdin.on('data', (chunk: unknown) => stdinChunks.push(String(chunk)))
        return child as unknown as PiChildProcess
      }
    })
  }

  async function connectClient(telegramToken = 'tok'): Promise<TestClient> {
    const socket = connect(channel)
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    const client = new TestClient(socket)
    clients.push(client)
    client.send({
      type: 'hello',
      token: readDaemonToken(userDataDir) ?? '',
      protoVersion: DAEMON_PROTO_VERSION,
      appVersion: '0.7.0',
      telegramToken
    })
    await flushIo()
    return client
  }

  it('with zero clients the daemon answers queued and sends the message itself', async () => {
    startServer()
    expect(await server.start()).toBe('started')
    const a = await connectClient()
    a.send({ type: 'spawn', id: 's1', spec: SPEC, sessionFile: 'C:\\proj\\a.jsonl' })
    await flushIo()
    expect(a.response('s1')?.['ok']).toBe(true)
    // Ребёнок в ходе — при отключении клиента не считается idle и не умирает.
    children[0].emitData('{"type":"agent_start"}\n')
    await flushIo()
    a.socket.destroy()
    await flushIo()
    children[0].emitData(telegramFrame('t1', 'done'))
    await flushIo()
    expect(stdinChunks).toHaveLength(1)
    expect(JSON.parse(stdinChunks[0]!)).toEqual({ type: 'extension_ui_response', id: 't1', value: 'queued' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const init = fetchMock.mock.calls[0]![1] as { body: string }
    expect(JSON.parse(init.body)).toMatchObject({ chat_id: '42', text: 'proj · session: done' })
  })

  it('with a connected client the daemon does not answer and does not send', async () => {
    startServer()
    expect(await server.start()).toBe('started')
    const a = await connectClient()
    a.send({ type: 'spawn', id: 's1', spec: SPEC, sessionFile: 'C:\\proj\\a.jsonl' })
    await flushIo()
    expect(a.response('s1')?.['ok']).toBe(true)
    children[0].emitData(telegramFrame('t1', 'done'))
    await flushIo()
    expect(stdinChunks).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})