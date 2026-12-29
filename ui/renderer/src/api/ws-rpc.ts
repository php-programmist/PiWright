/** WS-клиент транспорта RPC (сторона renderer'а, веб-режим): кадры из shared/rpc-transport.ts.
 *  Соединение — `/rpc` того же origin (cookie авторизации браузер ставит сам). Сокет
 *  инъекцируется для тестов; по умолчанию — браузерный WebSocket. */
import type {
  RpcClientFrame,
  RpcPlatform,
  RpcServerFrame,
  RpcTransport
} from '../../../shared/rpc-transport'
import { RPC_MAX_MESSAGE_BYTES, RPC_RECONNECTED_CHANNEL } from '../../../shared/rpc-transport'
import { TERM_INPUT_CHANNEL, TERM_RESIZE_CHANNEL } from '../../../shared/ipc-contracts'
import { useErrorToastsStore } from '../stores/error-toasts'

const TOAST_EXCLUDED_CHANNELS = new Set([TERM_INPUT_CHANNEL, TERM_RESIZE_CHANNEL])
const PING_CHANNEL = 'ping'
const CLOSED_ERROR = 'RPC connection is closed'

/** Минимальный интерфейс сокета (структурно — браузерный WebSocket). */
export interface WsLike {
  send(data: string): void
  close(): void
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
}

export interface WsRpcConnection {
  transport: RpcTransport
  platform: RpcPlatform
  version: string
  close(): void
}

export interface WsRpcTimings {
  heartbeatMs?: number
  heartbeatTimeoutMs?: number
  reconnectBaseMs?: number
  reconnectMaxMs?: number
}

const DEFAULT_HEARTBEAT_MS = 15_000
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 5_000
const HEARTBEAT_STALL_SLACK_MS = 1_000
const DEFAULT_RECONNECT_BASE_MS = 1_000
const DEFAULT_RECONNECT_MAX_MS = 15_000

function parseFrame(text: unknown): RpcServerFrame | null {
  if (typeof text !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const t = (parsed as Record<string, unknown>)['t']
    return t === 'hello' || t === 'result' || t === 'error' || t === 'event' ? (parsed as RpcServerFrame) : null
  } catch {
    return null
  }
}

export function connectWsRpc(
  url: string,
  createSocket: (url: string) => WsLike = (u) => new WebSocket(u) as unknown as WsLike,
  timings: WsRpcTimings = {}
): Promise<WsRpcConnection> {
  const heartbeatMs = timings.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const heartbeatTimeoutMs = timings.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
  const reconnectBaseMs = timings.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS
  const reconnectMaxMs = timings.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS

  return new Promise((resolve, reject) => {
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void; channel: string }>()
    const subscribers = new Map<string, Set<(value: unknown) => void>>()
    const buffered = new Map<string, unknown[]>()
    const encoder = new TextEncoder()
    let socket: WsLike | null = null
    let connection: WsRpcConnection | null = null
    let nextId = 1
    let settled = false
    let ready = false
    let closedByUser = false
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null
    let heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | null = null
    let pingId: number | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let reconnectAttempt = 0

    const detach = (sock: WsLike | null): void => {
      if (sock === null) return
      sock.onopen = null
      sock.onmessage = null
      sock.onclose = null
      sock.onerror = null
    }

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      detach(socket)
      socket = null
      reject(err)
    }

    const emit = (channel: string, value: unknown): void => {
      const set = subscribers.get(channel)
      if (set === undefined) {
        const queue = buffered.get(channel) ?? []
        queue.push(value)
        if (queue.length > 100) queue.shift()
        buffered.set(channel, queue)
        return
      }
      for (const cb of set) cb(value)
    }

    const stopHeartbeat = (): void => {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = null
      }
      if (heartbeatTimeoutTimer !== null) {
        clearTimeout(heartbeatTimeoutTimer)
        heartbeatTimeoutTimer = null
      }
      pingId = null
    }

    const sendPing = (): void => {
      const sock = socket
      if (!ready || pingId !== null || sock === null) return
      const id = nextId++
      pingId = id
      pending.set(id, {
        resolve: () => {
          pingId = null
          if (heartbeatTimeoutTimer !== null) {
            clearTimeout(heartbeatTimeoutTimer)
            heartbeatTimeoutTimer = null
          }
        },
        reject: () => {},
        channel: PING_CHANNEL
      })
      const armedAt = Date.now()
      heartbeatTimeoutTimer = setTimeout(() => {
        heartbeatTimeoutTimer = null
        const elapsed = Date.now() - armedAt
        if (elapsed > heartbeatTimeoutMs + HEARTBEAT_STALL_SLACK_MS) {
          // Late timer means the event loop was stalled, not that the server is dead.
          pending.delete(id)
          pingId = null
          sendPing()
          return
        }
        pingId = null
        handleDeath()
      }, heartbeatTimeoutMs)
      try {
        sock.send(JSON.stringify({ t: 'invoke', id, channel: PING_CHANNEL, args: [] } as RpcClientFrame))
      } catch {
        handleDeath()
      }
    }

    const startHeartbeat = (): void => {
      stopHeartbeat()
      heartbeatTimer = setInterval(sendPing, heartbeatMs)
    }

    const scheduleReconnect = (): void => {
      if (closedByUser || reconnectTimer !== null) return
      const delay = Math.min(reconnectBaseMs * 2 ** reconnectAttempt, reconnectMaxMs)
      reconnectAttempt += 1
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        openSocket(false)
      }, delay)
    }

    const handleDeath = (): void => {
      if (closedByUser) return
      ready = false
      stopHeartbeat()
      const dead = socket
      socket = null
      detach(dead)
      if (dead !== null) {
        try {
          dead.close()
        } catch {
          // сокет уже мёртв
        }
      }
      const err = new Error(CLOSED_ERROR)
      for (const entry of pending.values()) entry.reject(err)
      pending.clear()
      scheduleReconnect()
    }

    const close = (): void => {
      closedByUser = true
      ready = false
      stopHeartbeat()
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      const sock = socket
      socket = null
      detach(sock)
      if (sock !== null) {
        try {
          sock.close()
        } catch {
          // сокет уже мёртв
        }
      }
      const err = new Error(CLOSED_ERROR)
      for (const entry of pending.values()) entry.reject(err)
      pending.clear()
    }

    const onFrame = (sock: WsLike, data: unknown): void => {
      const frame = parseFrame(data)
      if (frame === null) return
      if (frame.t === 'hello') {
        if (socket !== sock || ready) return
        ready = true
        reconnectAttempt = 0
        startHeartbeat()
        if (!settled) {
          settled = true
          connection = { transport, platform: frame.platform, version: frame.version, close }
          resolve(connection)
          return
        }
        if (connection !== null) {
          connection.platform = frame.platform
          connection.version = frame.version
        }
        emit(RPC_RECONNECTED_CHANNEL, null)
        return
      }
      if (!settled) return
      if (frame.t === 'result') {
        const entry = pending.get(frame.id)
        if (entry === undefined) return
        pending.delete(frame.id)
        if (frame.ok) entry.resolve(frame.value)
        else {
          if (!TOAST_EXCLUDED_CHANNELS.has(entry.channel)) useErrorToastsStore.getState().pushChannel(entry.channel, frame.error)
          entry.reject(new Error(frame.error))
        }
        return
      }
      if (frame.t === 'event') {
        emit(frame.channel, frame.value)
        return
      }
      if (frame.t === 'error') {
        useErrorToastsStore.getState().push(frame.error)
        return
      }
    }

    const openSocket = (isInitial: boolean): void => {
      let sock: WsLike
      try {
        sock = createSocket(url)
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        if (isInitial) fail(error)
        else scheduleReconnect()
        return
      }
      socket = sock
      sock.onclose = () => {
        if (!settled) fail(new Error('WebSocket closed before hello'))
        else handleDeath()
      }
      sock.onerror = () => {
        if (!settled) fail(new Error('WebSocket error'))
        else handleDeath()
      }
      sock.onmessage = (event) => onFrame(sock, event.data)
    }

    const transport: RpcTransport = {
      invoke: (channel, ...args) =>
        new Promise((resolveInvoke, rejectInvoke) => {
          const sock = socket
          if (closedByUser || !ready || sock === null) {
            rejectInvoke(new Error(CLOSED_ERROR))
            return
          }
          const id = nextId++
          const request: RpcClientFrame = { t: 'invoke', id, channel, args }
          let text: string
          try {
            text = JSON.stringify(request)
          } catch (err) {
            rejectInvoke(err instanceof Error ? err : new Error(String(err)))
            return
          }
          // Пре-чек размера: сервер закрывает сокет на кадре сверх лимита — отклоняем запрос
          // локально, чтобы большая вложка не роняла всю сессию.
          if (encoder.encode(text).length > RPC_MAX_MESSAGE_BYTES) {
            rejectInvoke(new Error('Request is too large (limit is 64 MiB)'))
            return
          }
          pending.set(id, { resolve: resolveInvoke, reject: rejectInvoke, channel })
          try {
            sock.send(text)
          } catch (err) {
            pending.delete(id)
            rejectInvoke(err instanceof Error ? err : new Error(String(err)))
          }
        }),
      subscribe: (channel, cb) => {
        let set = subscribers.get(channel)
        const isFirst = set === undefined
        if (set === undefined) {
          set = new Set()
          subscribers.set(channel, set)
        }
        set.add(cb)
        if (isFirst) {
          const queue = buffered.get(channel)
          if (queue !== undefined) {
            buffered.delete(channel)
            for (const value of queue) cb(value)
          }
        }
        return () => {
          set.delete(cb)
        }
      }
    }

    openSocket(true)
  })
}
