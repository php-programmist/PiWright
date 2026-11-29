import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { connect, type Socket } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DaemonServer } from '../src/main/daemon/server'
import { daemonChannelPath, DAEMON_PROTO_VERSION } from '../src/main/daemon/protocol'
import { readDaemonToken } from '../src/main/daemon/token'
import { daemonResumePath, loadResumeEntries, saveResumeEntries } from '../src/main/daemon/resume-store'
import type { PiChildProcess, PiSpawnSpec } from '../src/main/pi/backends/types'
import { FakeChild } from './helpers/fake-child'

const SPEC: PiSpawnSpec = { mode: 'native', piPath: 'pi', args: ['--mode', 'rpc'], cwd: 'C:\\proj', env: null }

function flushIo(times = 4): Promise<void> {
  let promise = Promise.resolve()
  for (let i = 0; i < times; i++) {
    promise = promise.then(() => new Promise<void>((resolve) => setImmediate(resolve)))
  }
  return promise
}

describe('daemon resume store', () => {
  let userDataDir: string

  beforeEach(() => {
    userDataDir = mkdtempSync(join(tmpdir(), 'piwright-resume-'))
  })

  afterEach(() => {
    rmSync(userDataDir, { recursive: true, force: true })
  })

  it('saves and loads entries roundtrip', () => {
    const entries = [{ sessionFile: 'C:\\proj\\a.jsonl', projectDir: 'C:\\proj', title: 'fix', updatedAt: 123 }]
    expect(saveResumeEntries(userDataDir, entries)).toBe(true)
    expect(loadResumeEntries(userDataDir)).toEqual(entries)
  })

  it('returns empty for missing, corrupt or non-array files and drops malformed entries', () => {
    expect(loadResumeEntries(userDataDir)).toEqual([])
    writeFileSync(daemonResumePath(userDataDir), '{broken', 'utf8')
    expect(loadResumeEntries(userDataDir)).toEqual([])
    writeFileSync(daemonResumePath(userDataDir), '{"a":1}', 'utf8')
    expect(loadResumeEntries(userDataDir)).toEqual([])
    writeFileSync(
      daemonResumePath(userDataDir),
      JSON.stringify([{ sessionFile: 'ok.jsonl', projectDir: 'C:\\p' }, { sessionFile: 42 }, null, { projectDir: 'C:\\p' }]),
      'utf8'
    )
    expect(loadResumeEntries(userDataDir)).toEqual([{ sessionFile: 'ok.jsonl', projectDir: 'C:\\p' }])
  })
})

describe('daemon server resume tracking', () => {
  let userDataDir: string
  let channel: string
  let server: DaemonServer
  const children: FakeChild[] = []
  let socket: Socket | null = null

  beforeEach(() => {
    userDataDir = mkdtempSync(join(tmpdir(), 'piwright-daemon-'))
    channel = process.platform === 'win32' ? `\\\\.\\pipe\\piwright-daemon-resume-${randomUUID()}` : daemonChannelPath(userDataDir)
    children.length = 0
  })

  afterEach(async () => {
    await server?.stop()
    socket?.destroy()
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

  async function connectAndSpawn(sessionFile: string): Promise<void> {
    socket = connect(channel)
    await new Promise<void>((resolve, reject) => {
      socket!.once('connect', resolve)
      socket!.once('error', reject)
    })
    socket!.setEncoding('utf8')
    const lines: string[] = []
    let buffer = ''
    socket!.on('data', (chunk: string) => {
      buffer += chunk
      for (;;) {
        const nl = buffer.indexOf('\n')
        if (nl < 0) break
        lines.push(buffer.slice(0, nl))
        buffer = buffer.slice(nl + 1)
      }
    })
    socket!.write(`${JSON.stringify({ type: 'hello', token: readDaemonToken(userDataDir) ?? '', protoVersion: DAEMON_PROTO_VERSION, appVersion: '0.7.0' })}\n`)
    await flushIo()
    socket!.write(`${JSON.stringify({ type: 'spawn', id: 'r1', spec: SPEC, sessionFile })}\n`)
    await flushIo()
    expect(lines.some((l) => l.includes('"sessionKey"'))).toBe(true)
  }

  it('writes a resume entry on agent_start and removes it on turn end', async () => {
    startServer()
    expect(await server.start()).toBe('started')
    await connectAndSpawn('C:\\proj\\a.jsonl')
    children[0].emitData('{"type":"agent_start"}\n')
    await flushIo()
    expect(loadResumeEntries(userDataDir)).toEqual([
      { sessionFile: 'C:\\proj\\a.jsonl', projectDir: 'C:\\proj', title: null, updatedAt: expect.any(Number) }
    ])
    children[0].emitData('{"type":"agent_end"}\n')
    await flushIo()
    expect(loadResumeEntries(userDataDir)).toEqual([])
  })

  it('agent_settled also removes the entry, session_info title lands in the next entry', async () => {
    startServer()
    expect(await server.start()).toBe('started')
    await connectAndSpawn('C:\\proj\\b.jsonl')
    children[0].emitData('{"type":"agent_start"}\n{"type":"session_info_changed","name":"My fix"}\n')
    await flushIo()
    expect(loadResumeEntries(userDataDir)[0]?.title).toBeNull()
    children[0].emitData('{"type":"agent_end"}\n')
    await flushIo()
    children[0].emitData('{"type":"agent_start"}\n')
    await flushIo()
    expect(loadResumeEntries(userDataDir)).toEqual([
      { sessionFile: 'C:\\proj\\b.jsonl', projectDir: 'C:\\proj', title: 'My fix', updatedAt: expect.any(Number) }
    ])
    children[0].emitData('{"type":"agent_settled","aborted":false}\n')
    await flushIo()
    expect(loadResumeEntries(userDataDir)).toEqual([])
  })

  it('keeps entries from the previous (killed) daemon and merges new ones', async () => {
    saveResumeEntries(userDataDir, [
      { sessionFile: 'C:\\proj\\old.jsonl', projectDir: 'C:\\old', title: 'old turn', updatedAt: 1 }
    ])
    startServer()
    expect(await server.start()).toBe('started')
    await connectAndSpawn('C:\\proj\\new.jsonl')
    children[0].emitData('{"type":"agent_start"}\n')
    await flushIo()
    const files = loadResumeEntries(userDataDir).map((e) => e.sessionFile)
    expect(files).toEqual(['C:\\proj\\old.jsonl', 'C:\\proj\\new.jsonl'])
  })
})
