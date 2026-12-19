/** Выбор транспорта при старте renderer'а: window.piwright от preload (Electron) или
 *  WS-клиент `/rpc` (веб-режим). URL — инъецированный `window.__piwrightRpc` (десктоп,
 *  секрет в query) либо same-origin `${ws|wss}://${location.host}/rpc` (headless).
 *  В WS-режиме собранный API присваивается window.piwright — весь код renderer'а остаётся
 *  транспорт-слепым; нативные диалоги заменяются браузерными (web-overrides), маркер
 *  __piwrightWeb читает api/web.ts. */
import { createPiWrightApi } from '../../../shared/piwright-api'
import { connectWsRpc } from './ws-rpc'
import { withWebOverrides } from './web-overrides'

export type TransportKind = 'preload' | 'ws'

export async function ensurePiWrightApi(): Promise<TransportKind> {
  if (window.piwright !== undefined) return 'preload'
  const injected = window.__piwrightRpc
  const native = typeof injected === 'string' && injected.length > 0
  const url = native
    ? injected
    : `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/rpc`
  const connection = await connectWsRpc(url)
  window.__piwrightWeb = !native
  const api = withWebOverrides(createPiWrightApi(connection.transport, connection.platform), native)
  window.piwright = api
  const pong = await api.ping()
  if (pong !== 'pong') throw new Error(`Unexpected ping response: ${String(pong)}`)
  return 'ws'
}