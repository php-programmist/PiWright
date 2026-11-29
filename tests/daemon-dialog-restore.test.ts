import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { connect, type Socket } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DaemonServer } from '../src/main/daemon/server'
import { daemonChannelPath, DAEMON_PROTO_VERSION } from '../src/main/daemon/protocol'
import { readDaemonToken } from '../src/main/daemon/token'
import type { PiChildProcess, PiSpawnSpec } from '../src/main/pi/backends/types'
import { FakeChild } from './helpers/fake-child'

const SPEC: PiSpawnSpec = { mode: 'native', piPath: 'pi', args: ['--mode', 'rpc'], cwd: 'C:\\proj', env: null }

const CONFIRM_FRAME = { type: 'extension_ui_request', id: 'd1', method: 'confirm', title: 'Allow?', message: 'Write files' }

function flushIo(times = 4): Promise<void> {
  let promise = Promise.resolve()
  for (let i = 0; i < times; i++) {
    promise = promise.then(() => new Promise<void>((resolve) => setImmediate(resolve)))
  }
  return promise
}

/** Клиент демона в тесте: собирает ответы, шлёт команды. */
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

describe('daemon pending dialog restore', () => {
  let userDataDir: string
  let channel: string
  let server: DaemonServer
  const children: FakeChild[] = []
  const clients: TestClient[] = []

  beforeEach(() => {
    userDataDir = mkdtempSync(join(tmpdir(), 'piwright-daemon-dialog-'))
    channel =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\piwright-daemon-dialog-${randomUUID()}`
        : daemonChannelPath(userDataDir)
    children.length = 0
    clients.length = 0
  })

  afterEach(async () => {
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
      spawnChild: async () => {
        const child = new FakeChild()
        children.push(child)
        return child as unknown as PiChildProcess
      }
    })
  }

  async function connectClient(): Promise<TestClient> {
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
      appVersion: '0.7.0'
    })
    await flushIo()
    return client
  }

  async function spawn(client: TestClient, id: string, sessionFile: string): Promise<Record<string, unknown>> {
    client.send({ type: 'spawn', id, spec: SPEC, sessionFile })
    await flushIo()
    const response = client.response(id)
    expect(response?.['ok']).toBe(true)
    return response?.['data'] as Record<string, unknown>
  }

  it('stores a dialog frame and replays it to the next attaching client', async () => {
    startServer()
    expect(await server.start()).toBe('started')
    const a = await connectClient()
    const first = await spawn(a, 's1', 'C:\\proj\\a.jsonl')
    expect(first['attached']).toBe(false)
    // Диалог при живом клиенте тоже сохраняется: клиент может закрыться, не ответив.
    children[0].emitData(`${JSON.stringify(CONFIRM_FRAME)}\n`)
    await flushIo()
    const b = await connectClient()
    const second = await spawn(b, 's2', 'C:\\proj\\a.jsonl')
    expect(second['attached']).toBe(true)
    expect(second['pendingDialogs']).toEqual([CONFIRM_FRAME])
  })

  it('drops the stored dialog once the answer passes through stdin', async () => {
    startServer()
    expect(await server.start()).toBe('started')
    const a = await connectClient()
    await spawn(a, 's1', 'C:\\proj\\a.jsonl')
    children[0].emitData(`${JSON.stringify(CONFIRM_FRAME)}\n`)
    await flushIo()
    const b = await connectClient()
    const second = await spawn(b, 's2', 'C:\\proj\\a.jsonl')
    const sessionKey = second['sessionKey'] as string
    b.send({
      type: 'input',
      sessionKey,
      chunk: `${JSON.stringify({ type: 'extension_ui_response', id: 'd1', confirmed: true })}\n`
    })
    await flushIo()
    const c = await connectClient()
    const third = await spawn(c, 's3', 'C:\\proj\\a.jsonl')
    expect(third['pendingDialogs']).toEqual([])
  })

  it('clears pending dialogs when the turn ends', async () => {
    startServer()
    expect(await server.start()).toBe('started')
    const a = await connectClient()
    await spawn(a, 's1', 'C:\\proj\\a.jsonl')
    children[0].emitData(`${JSON.stringify(CONFIRM_FRAME)}\n{"type":"agent_end"}\n`)
    await flushIo()
    const b = await connectClient()
    const second = await spawn(b, 's2', 'C:\\proj\\a.jsonl')
    expect(second['pendingDialogs']).toEqual([])
  })

  it('keeps the frame for a background child (no clients) and replays it on attach', async () => {
    startServer()
    expect(await server.start()).toBe('started')
    const a = await connectClient()
    await spawn(a, 's1', 'C:\\proj\\a.jsonl')
    // Ребёнок в ходе — при отключении клиента не считается idle и не умирает.
    children[0].emitData('{"type":"agent_start"}\n')
    await flushIo()
    a.socket.destroy()
    await flushIo()
    children[0].emitData(`${JSON.stringify(CONFIRM_FRAME)}\n`)
    await flushIo()
    const b = await connectClient()
    const second = await spawn(b, 's2', 'C:\\proj\\a.jsonl')
    expect(second['attached']).toBe(true)
    expect(second['pendingDialogs']).toEqual([CONFIRM_FRAME])
  })
})
