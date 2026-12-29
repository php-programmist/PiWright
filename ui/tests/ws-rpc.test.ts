import { describe, expect, it, vi } from 'vitest'
import { connectWsRpc } from '../renderer/src/api/ws-rpc'
import { RPC_MAX_MESSAGE_BYTES, RPC_RECONNECTED_CHANNEL } from '../shared/rpc-transport'
import type { WsLike } from '../renderer/src/api/ws-rpc'

/** Фейковый браузерный WebSocket: тест управляет доставкой кадров вручную. */
function fakeSocket(): WsLike & {
  outgoing: string[]
  serverSend(text: string): void
  closeFromServer(): void
  fail(): void
} {
  const self = {
    outgoing: [] as string[],
    send(data: string): void {
      self.outgoing.push(data)
    },
    close(): void {},
    onopen: null as (() => void) | null,
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    serverSend(text: string): void {
      self.onmessage?.({ data: text })
    },
    closeFromServer(): void {
      self.onclose?.()
    },
    fail(): void {
      self.onerror?.()
    }
  }
  return self
}

function hello(): string {
  return JSON.stringify({ t: 'hello', platform: 'linux', version: '1.2.3' })
}

function socketFactory(): { sockets: ReturnType<typeof fakeSocket>[]; create: (url: string) => WsLike } {
  const sockets: ReturnType<typeof fakeSocket>[] = []
  return {
    sockets,
    create: () => {
      const socket = fakeSocket()
      sockets.push(socket)
      return socket
    }
  }
}

const FAST_TIMINGS = { reconnectBaseMs: 1, reconnectMaxMs: 5 }

describe('connectWsRpc', () => {
  it('resolves after hello with platform and version', async () => {
    const socket = fakeSocket()
    const pending = connectWsRpc('ws://x/rpc', () => socket)
    socket.serverSend(hello())
    const connection = await pending
    expect(connection.platform).toBe('linux')
    expect(connection.version).toBe('1.2.3')
  })

  it('rejects when the socket errors or closes before hello', async () => {
    const socket = fakeSocket()
    const pending = connectWsRpc('ws://x/rpc', () => socket)
    socket.fail()
    await expect(pending).rejects.toThrow('WebSocket error')

    const socket2 = fakeSocket()
    const pending2 = connectWsRpc('ws://x/rpc', () => socket2)
    socket2.closeFromServer()
    await expect(pending2).rejects.toThrow('WebSocket closed before hello')
  })

  it('invoke sends a numbered frame and resolves on result', async () => {
    const socket = fakeSocket()
    const pending = connectWsRpc('ws://x/rpc', () => socket)
    socket.serverSend(hello())
    const { transport } = await pending
    const call = transport.invoke('git:status', { dir: '/x' }, 2)
    await Promise.resolve()
    expect(socket.outgoing).toEqual([JSON.stringify({ t: 'invoke', id: 1, channel: 'git:status', args: [{ dir: '/x' }, 2] })])
    socket.serverSend(JSON.stringify({ t: 'result', id: 1, ok: true, value: { ok: true, error: null } }))
    await expect(call).resolves.toEqual({ ok: true, error: null })
  })

  it('invoke rejects on ok:false with the server error text', async () => {
    const socket = fakeSocket()
    const pending = connectWsRpc('ws://x/rpc', () => socket)
    socket.serverSend(hello())
    const { transport } = await pending
    const call = transport.invoke('sessions:new', 'bad')
    await Promise.resolve()
    socket.serverSend(JSON.stringify({ t: 'result', id: 1, ok: false, error: 'Invalid project' }))
    await expect(call).rejects.toThrow('Invalid project')
  })

  it('events fan out to subscribers until unsubscribed', async () => {
    const socket = fakeSocket()
    const pending = connectWsRpc('ws://x/rpc', () => socket)
    socket.serverSend(hello())
    const { transport } = await pending
    const seen: unknown[] = []
    const off = transport.subscribe('pi:status', (value) => seen.push(value))
    socket.serverSend(JSON.stringify({ t: 'event', channel: 'pi:status', value: { hostId: 'h1' } }))
    off()
    socket.serverSend(JSON.stringify({ t: 'event', channel: 'pi:status', value: { hostId: 'h2' } }))
    expect(seen).toEqual([{ hostId: 'h1' }])
  })

  it('buffers events emitted before the first subscriber and flushes them in order', async () => {
    const socket = fakeSocket()
    const pending = connectWsRpc('ws://x/rpc', () => socket)
    socket.serverSend(hello())
    const { transport } = await pending
    socket.serverSend(JSON.stringify({ t: 'event', channel: 'pi:status', value: { hostId: 'h1' } }))
    socket.serverSend(JSON.stringify({ t: 'event', channel: 'pi:status', value: { hostId: 'h2' } }))
    const seen: unknown[] = []
    transport.subscribe('pi:status', (value) => seen.push(value))
    expect(seen).toEqual([{ hostId: 'h1' }, { hostId: 'h2' }])
    socket.serverSend(JSON.stringify({ t: 'event', channel: 'pi:status', value: { hostId: 'h3' } }))
    expect(seen).toEqual([{ hostId: 'h1' }, { hostId: 'h2' }, { hostId: 'h3' }])
    const second: unknown[] = []
    transport.subscribe('pi:status', (value) => second.push(value))
    expect(second).toEqual([])
  })

  it('caps the pre-subscribe buffer at 100 frames, dropping the oldest', async () => {
    const socket = fakeSocket()
    const pending = connectWsRpc('ws://x/rpc', () => socket)
    socket.serverSend(hello())
    const { transport } = await pending
    for (let i = 0; i < 101; i += 1) {
      socket.serverSend(JSON.stringify({ t: 'event', channel: 'pi:event', value: i }))
    }
    const seen: unknown[] = []
    transport.subscribe('pi:event', (value) => seen.push(value))
    expect(seen).toHaveLength(100)
    expect(seen[0]).toBe(1)
  })

  it('rejects pending and new invokes after the connection drops', async () => {
    const socket = fakeSocket()
    const pending = connectWsRpc('ws://x/rpc', () => socket)
    socket.serverSend(hello())
    const { transport, close } = await pending
    const call = transport.invoke('settings:get')
    await Promise.resolve()
    socket.closeFromServer()
    await expect(call).rejects.toThrow('RPC connection is closed')
    await expect(transport.invoke('settings:get')).rejects.toThrow('RPC connection is closed')
    close()
  })

  it('rejects oversize invokes locally without touching the socket', async () => {
    const socket = fakeSocket()
    const pending = connectWsRpc('ws://x/rpc', () => socket)
    socket.serverSend(hello())
    const { transport, close } = await pending
    const big = 'x'.repeat(RPC_MAX_MESSAGE_BYTES + 1)
    await expect(transport.invoke('attachments:put', big)).rejects.toThrow('Request is too large')
    expect(socket.outgoing).toEqual([])
    close()
  })

  it('ignores malformed and unknown frames', async () => {
    const socket = fakeSocket()
    const pending = connectWsRpc('ws://x/rpc', () => socket)
    socket.serverSend('garbage')
    socket.serverSend(JSON.stringify({ t: 'result', id: 99, ok: true, value: 1 }))
    socket.serverSend(hello())
    await expect(pending).resolves.toBeDefined()
  })

  it('reconnects after the server closes the socket and keeps the same transport', async () => {
    const { sockets, create } = socketFactory()
    const pending = connectWsRpc('ws://x/rpc', create, FAST_TIMINGS)
    sockets[0].serverSend(hello())
    const connection = await pending
    const reconnected = new Promise<void>((done) => {
      connection.transport.subscribe(RPC_RECONNECTED_CHANNEL, () => done())
    })
    sockets[0].closeFromServer()
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    sockets[1].serverSend(hello())
    await reconnected
    const call = connection.transport.invoke('git:status')
    await Promise.resolve()
    expect(sockets[1].outgoing).toEqual([JSON.stringify({ t: 'invoke', id: 1, channel: 'git:status', args: [] })])
    sockets[1].serverSend(JSON.stringify({ t: 'result', id: 1, ok: true, value: 'ok' }))
    await expect(call).resolves.toBe('ok')
    connection.close()
  })

  it('keeps subscribers across a reconnect', async () => {
    const { sockets, create } = socketFactory()
    const pending = connectWsRpc('ws://x/rpc', create, FAST_TIMINGS)
    sockets[0].serverSend(hello())
    const connection = await pending
    const seen: unknown[] = []
    connection.transport.subscribe('pi:status', (value) => seen.push(value))
    const reconnected = new Promise<void>((done) => {
      connection.transport.subscribe(RPC_RECONNECTED_CHANNEL, () => done())
    })
    sockets[0].closeFromServer()
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    sockets[1].serverSend(hello())
    await reconnected
    sockets[1].serverSend(JSON.stringify({ t: 'event', channel: 'pi:status', value: { hostId: 'h9' } }))
    expect(seen).toEqual([{ hostId: 'h9' }])
    connection.close()
  })

  it('emits the reconnect event once per reconnect and never on the first connect', async () => {
    const { sockets, create } = socketFactory()
    const pending = connectWsRpc('ws://x/rpc', create, FAST_TIMINGS)
    sockets[0].serverSend(hello())
    const connection = await pending
    let count = 0
    connection.transport.subscribe(RPC_RECONNECTED_CHANNEL, () => {
      count += 1
    })
    expect(count).toBe(0)
    sockets[0].closeFromServer()
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    sockets[1].serverSend(hello())
    expect(count).toBe(1)
    connection.close()
  })

  it('declares the socket dead when the ping goes unanswered', async () => {
    const { sockets, create } = socketFactory()
    const pending = connectWsRpc('ws://x/rpc', create, {
      heartbeatMs: 5,
      heartbeatTimeoutMs: 5,
      reconnectBaseMs: 1,
      reconnectMaxMs: 5
    })
    sockets[0].serverSend(hello())
    const connection = await pending
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    expect(sockets[0].outgoing.some((text) => text.includes('"channel":"ping"'))).toBe(true)
    await expect(connection.transport.invoke('settings:get')).rejects.toThrow('RPC connection is closed')
    connection.close()
  })

  it('keeps the socket when a ping timeout fires late after a stall', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    let now = 1_000_000
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const heartbeatMs = 1000
    const heartbeatTimeoutMs = 500
    let connection: Awaited<ReturnType<typeof connectWsRpc>> | null = null
    try {
      const { sockets, create } = socketFactory()
      const pending = connectWsRpc('ws://x/rpc', create, {
        heartbeatMs,
        heartbeatTimeoutMs,
        reconnectBaseMs: 60_000,
        reconnectMaxMs: 60_000
      })
      sockets[0].serverSend(hello())
      connection = await pending
      await vi.advanceTimersByTimeAsync(heartbeatMs)
      const pings = (): string[] => sockets[0].outgoing.filter((text) => text.includes('"channel":"ping"'))
      expect(pings()).toHaveLength(1)
      now += heartbeatTimeoutMs + 1000 + 1
      await vi.advanceTimersByTimeAsync(heartbeatTimeoutMs)
      expect(pings()).toHaveLength(2)
      expect(sockets).toHaveLength(1)
      const call = connection.transport.invoke('settings:get')
      void call.catch(() => {})
      expect(sockets[0].outgoing.some((text) => text.includes('"channel":"settings:get"'))).toBe(true)
    } finally {
      connection?.close()
      dateNow.mockRestore()
      vi.useRealTimers()
    }
  })

  it('keeps a healthy socket alive when the ping is answered', async () => {
    const { sockets, create } = socketFactory()
    const pending = connectWsRpc('ws://x/rpc', create, {
      heartbeatMs: 10,
      heartbeatTimeoutMs: 100,
      reconnectBaseMs: 1,
      reconnectMaxMs: 5
    })
    sockets[0].serverSend(hello())
    const connection = await pending
    const answered = new Set<number>()
    const answer = setInterval(() => {
      for (const text of sockets[0].outgoing) {
        const frame = JSON.parse(text) as { id: number; channel: string }
        if (frame.channel !== 'ping' || answered.has(frame.id)) continue
        answered.add(frame.id)
        sockets[0].serverSend(JSON.stringify({ t: 'result', id: frame.id, ok: true, value: 'pong' }))
      }
    }, 2)
    await new Promise((done) => setTimeout(done, 120))
    clearInterval(answer)
    expect(answered.size).toBeGreaterThanOrEqual(3)
    expect(sockets).toHaveLength(1)
    connection.close()
  })
})
