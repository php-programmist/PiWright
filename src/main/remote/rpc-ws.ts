/** WS-транспорт RPC (серверная сторона): путь `/rpc` remote-сервера. Кадры — JSON
 *  (src/shared/rpc-transport.ts): invoke → result, события шины (EventBroadcaster) → event.
 *  Переиспользует самописный WsConnection (ws.ts) с увеличенным лимитом кадра (вложения base64). */
import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import type {
  RpcErrorFrame,
  RpcEventFrame,
  RpcHelloFrame,
  RpcPlatform,
  RpcResultFrame
} from '../../shared/rpc-transport'
import { RPC_MAX_MESSAGE_BYTES } from '../../shared/rpc-transport'
import {
  FILES_REVEAL_CHANNEL,
  MCP_REVEAL_CHANNEL,
  MODELS_REVEAL_CHANNEL,
  PROJECTS_REVEAL_CHANNEL,
  SETTINGS_REVEAL_CHANNEL,
  SHELL_OPEN_EXTERNAL_CHANNEL,
  SKILLS_REVEAL_CHANNEL
} from '../../shared/ipc-contracts'
import type { EventBroadcaster } from '../ipc/events'
import type { RpcRouter } from '../ipc/router'
import { WsConnection } from './ws'
import { errorMessage } from '../../shared/errors'

export type RpcUpgradeHandler = (req: IncomingMessage, socket: Socket) => void

export interface RpcWsOptions {
  router: RpcRouter
  events: EventBroadcaster
  platform: RpcPlatform
  appVersion: string
}

export interface RpcWsAttachment {
  upgrade: RpcUpgradeHandler
  /** Закрыть WS-соединения (остановка remote-сервера); event-sink остаётся до dispose. */
  closeConnections(): void
  /** Снять event-sink и закрыть соединения (остановка приложения). */
  dispose(): void
}

/** Каналы, открывающие файловый менеджер/браузер на машине хоста: удалённому (не loopback)
 *  WS-клиенту запрещены — гейтинг в UI (canReveal) не защита, а удобство. */
const LOCAL_ONLY_CHANNELS: ReadonlySet<string> = new Set([
  FILES_REVEAL_CHANNEL,
  MCP_REVEAL_CHANNEL,
  MODELS_REVEAL_CHANNEL,
  PROJECTS_REVEAL_CHANNEL,
  SETTINGS_REVEAL_CHANNEL,
  SHELL_OPEN_EXTERNAL_CHANNEL,
  SKILLS_REVEAL_CHANNEL
])

function isLoopbackPeer(remoteAddress: string | undefined): boolean {
  if (remoteAddress === undefined) return false
  return remoteAddress === '::1' || remoteAddress.startsWith('127.') || remoteAddress === '::ffff:127.0.0.1'
}

export function attachRpcWs(options: RpcWsOptions): RpcWsAttachment {
  const connections = new Set<WsConnection>()
  let nextSeq = 1

  const removeSink = options.events.addSink((channel, ...values) => {
    const frame: RpcEventFrame = {
      t: 'event',
      channel,
      value: values.length > 0 ? (values[0] ?? null) : null
    }
    const text = JSON.stringify(frame)
    for (const connection of connections) connection.send(text)
  })

  const hello: RpcHelloFrame = { t: 'hello', platform: options.platform, version: options.appVersion }

  const upgrade: RpcUpgradeHandler = (_req, socket) => {
    const local = isLoopbackPeer(socket.remoteAddress)
    const connection = new WsConnection(
      nextSeq++,
      socket,
      (text) => {
        void handleText(connection, text, local)
      },
      () => connections.delete(connection),
      RPC_MAX_MESSAGE_BYTES
    )
    connections.add(connection)
    connection.send(JSON.stringify(hello))
  }

  async function handleText(connection: WsConnection, text: string, local: boolean): Promise<void> {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const frame = parsed as Record<string, unknown>
    if (frame['t'] !== 'invoke') return
    const id = typeof frame['id'] === 'number' ? frame['id'] : null
    const channel = frame['channel']
    if (id === null || typeof channel !== 'string') {
      sendFrame(connection, { t: 'error', error: 'Malformed request' })
      return
    }
    const args = Array.isArray(frame['args']) ? frame['args'] : []
    if (!local && LOCAL_ONLY_CHANNELS.has(channel)) {
      sendFrame(connection, { t: 'result', id, ok: false, error: 'Channel is available only on the host machine' })
      return
    }
    try {
      const value = await options.router.invoke(channel, args)
      sendFrame(connection, { t: 'result', id, ok: true, value: value ?? null })
    } catch (err) {
      sendFrame(connection, { t: 'result', id, ok: false, error: errorMessage(err) })
    }
  }

  /** Стрингификация может бросить (циклические значения из каналов) — уходим на кадр ошибки,
   *  иначе void handleText даёт unhandled rejection. */
  function sendFrame(connection: WsConnection, frame: RpcResultFrame | RpcErrorFrame): void {
    let text: string
    try {
      text = JSON.stringify(frame)
    } catch {
      text = JSON.stringify({ t: 'error', error: 'Serialization failed' } satisfies RpcErrorFrame)
    }
    connection.send(text)
  }

  return {
    upgrade,
    closeConnections(): void {
      for (const connection of connections) connection.close()
      connections.clear()
    },
    dispose(): void {
      removeSink()
      for (const connection of connections) connection.close()
      connections.clear()
    }
  }
}
