/** Page-element pick via Overlay.setInspectMode({mode:'searchForNode'}).
 *  Electron rejects mode "inspect" (-32000). The click arrives as Overlay.inspectNodeRequested,
 *  not DOM.inspectNodeRequested. Commands go to wc.debugger directly: the proxy answers
 *  -32601 when sessionId is missing and never reaches the page.
 *  Overlay.enable returns "DOM should be enabled first" unless DOM.enable already ran.
 *  searchForNode without highlightConfig returns "highlight configuration parameter is missing". */
import type { BrowserElementGrab, BrowserInspectPick, BrowserInspectResult, BrowserTabEvent } from '../../shared/ipc-contracts'
import { stripPageUrl } from '../../shared/browser-grab'
import { errorMessage } from '../../shared/errors'
import type { BrowserService } from './browser-service'
import { ELEMENT_GRAB_FN } from './element-grab'

const INSPECT_HIGHLIGHT = {
  contentColor: { r: 111, g: 168, b: 220, a: 0.66 },
  paddingColor: { r: 147, g: 196, b: 125, a: 0.55 },
  borderColor: { r: 255, g: 229, b: 153, a: 0.66 },
  marginColor: { r: 246, g: 178, b: 107, a: 0.66 },
  showInfo: true
}

export interface InspectCdp {
  hold(tabId: string): boolean
  release(tabId: string): void
  sendCommand(tabId: string, method: string, params?: Record<string, unknown>): Promise<unknown>
  onMessage(cb: (tabId: string, method: string, params: unknown) => void): () => void
}

export interface BrowserInspect {
  set(tabId: string, on: boolean): Promise<BrowserInspectResult>
  onTabEvent(tabId: string, event: BrowserTabEvent): void
  disableAll(): Promise<void>
  dispose(): void
}

interface PageGrab {
  tag: string
  selector: string
  text: string
  nearby: string
  htmlSnippet: string
  styles: Record<string, string>
  rect: BrowserElementGrab['rect']
}

function isBox(value: unknown): value is { x: number; y: number; width: number; height: number } {
  if (value === null || typeof value !== 'object') return false
  const box = value as Record<string, unknown>
  return ['x', 'y', 'width', 'height'].every((key) => typeof box[key] === 'number' && Number.isFinite(box[key]))
}

function asPageGrab(value: unknown): PageGrab | null {
  if (value === null || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (raw['ok'] !== true) return null
  if (typeof raw['tag'] !== 'string' || typeof raw['selector'] !== 'string') return null
  if (typeof raw['text'] !== 'string' || typeof raw['nearby'] !== 'string' || typeof raw['htmlSnippet'] !== 'string') return null
  if (raw['htmlSnippet'].length > 4096) return null
  const rect = raw['rect']
  if (rect === null || typeof rect !== 'object') return null
  const boxes = rect as Record<string, unknown>
  if (!isBox(boxes['viewport']) || !isBox(boxes['page'])) return null
  const styles: Record<string, string> = {}
  if (raw['styles'] !== null && typeof raw['styles'] === 'object') {
    for (const [key, style] of Object.entries(raw['styles'] as Record<string, unknown>)) {
      if (typeof style === 'string') styles[key] = style
    }
  }
  return {
    tag: raw['tag'],
    selector: raw['selector'],
    text: raw['text'],
    nearby: raw['nearby'],
    htmlSnippet: raw['htmlSnippet'],
    styles,
    rect: { viewport: boxes['viewport'], page: boxes['page'] }
  }
}

function axLabel(value: unknown): { role: string | null; name: string | null } {
  if (value === null || typeof value !== 'object') return { role: null, name: null }
  const nodes = (value as { nodes?: unknown }).nodes
  const first = Array.isArray(nodes) ? nodes[0] : null
  if (first === null || typeof first !== 'object') return { role: null, name: null }
  const node = first as { role?: { value?: unknown }; name?: { value?: unknown } }
  return {
    role: typeof node.role?.value === 'string' ? node.role.value : null,
    name: typeof node.name?.value === 'string' ? node.name.value : null
  }
}

function objectIdOf(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null
  const object = (value as { object?: { objectId?: unknown } }).object
  return object !== undefined && typeof object.objectId === 'string' && object.objectId.length > 0 ? object.objectId : null
}

function callValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return null
  const result = (value as { result?: { value?: unknown } }).result
  return result === undefined ? null : result.value
}

export function createBrowserInspect(deps: {
  cdp: InspectCdp
  browser: BrowserService
  emitPick: (pick: BrowserInspectPick) => void
}): BrowserInspect {
  const held = new Set<string>()
  const capturing = new Set<string>()
  let disposed = false

  const arm = async (tabId: string): Promise<void> => {
    await deps.cdp.sendCommand(tabId, 'DOM.enable', {})
    await deps.cdp.sendCommand(tabId, 'Overlay.enable', {})
    await deps.cdp.sendCommand(tabId, 'Accessibility.enable', {})
    await deps.cdp.sendCommand(tabId, 'Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: INSPECT_HIGHLIGHT })
  }

  const disable = async (tabId: string): Promise<BrowserInspectResult> => {
    if (held.has(tabId)) {
      held.delete(tabId)
      try {
        await deps.cdp.sendCommand(tabId, 'Overlay.setInspectMode', { mode: 'none' })
        await deps.cdp.sendCommand(tabId, 'Overlay.hideHighlight', {})
      } catch {
        // Tab already closed or the debugger detached — still clear the flag.
      }
      deps.cdp.release(tabId)
    }
    if (deps.browser.webContentsOf(tabId) !== null) deps.browser.setInspecting(tabId, false)
    return { ok: true, error: null, on: false }
  }

  const enable = async (tabId: string): Promise<BrowserInspectResult> => {
    if (!held.has(tabId)) {
      if (!deps.cdp.hold(tabId)) return { ok: false, error: 'Browser debugger is not available', on: null }
      held.add(tabId)
    }
    try {
      await arm(tabId)
    } catch (err) {
      held.delete(tabId)
      deps.cdp.release(tabId)
      return { ok: false, error: errorMessage(err), on: null }
    }
    if (!deps.browser.setInspecting(tabId, true)) {
      held.delete(tabId)
      deps.cdp.release(tabId)
      return { ok: false, error: 'Unknown tab', on: null }
    }
    return { ok: true, error: null, on: true }
  }

  const readGrab = async (tabId: string, backendNodeId: number): Promise<BrowserElementGrab | null> => {
    const wc = deps.browser.webContentsOf(tabId)
    if (wc === null) return null
    const [resolved, ax] = await Promise.all([
      deps.cdp.sendCommand(tabId, 'DOM.resolveNode', { backendNodeId }),
      deps.cdp.sendCommand(tabId, 'Accessibility.queryAXTree', { backendNodeId })
    ])
    const objectId = objectIdOf(resolved)
    if (objectId === null) return null
    const called = await deps.cdp.sendCommand(tabId, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: ELEMENT_GRAB_FN,
      returnByValue: true
    })
    const page = asPageGrab(callValue(called))
    if (page === null) return null
    const label = axLabel(ax)
    return {
      url: stripPageUrl(wc.getURL()),
      title: wc.getTitle(),
      tabId,
      tag: page.tag,
      selector: page.selector,
      role: label.role,
      name: label.name,
      rect: page.rect,
      text: page.text,
      nearby: page.nearby,
      htmlSnippet: page.htmlSnippet,
      styles: page.styles
    }
  }

  const capture = async (tabId: string, backendNodeId: number): Promise<void> => {
    if (capturing.has(tabId) || disposed) return
    capturing.add(tabId)
    let grab: BrowserElementGrab | null = null
    try {
      grab = await readGrab(tabId, backendNodeId)
    } catch {
      grab = null
    } finally {
      capturing.delete(tabId)
    }
    if (grab === null || disposed || !held.has(tabId)) return
    deps.emitPick({ tabId, grab })
    await disable(tabId)
  }

  const offMessage = deps.cdp.onMessage((tabId, method, params) => {
    if (method !== 'Overlay.inspectNodeRequested' || !held.has(tabId)) return
    const backendNodeId = params !== null && typeof params === 'object' ? (params as { backendNodeId?: unknown }).backendNodeId : undefined
    if (typeof backendNodeId !== 'number' || !Number.isFinite(backendNodeId)) return
    void capture(tabId, backendNodeId)
  })

  return {
    set: (tabId, on) => {
      if (deps.browser.webContentsOf(tabId) === null) return Promise.resolve({ ok: false, error: 'Unknown tab', on: null })
      return on ? enable(tabId) : disable(tabId)
    },
    onTabEvent: (tabId, event) => {
      if (event.type === 'closed' && held.has(tabId)) {
        held.delete(tabId)
        deps.cdp.release(tabId)
        return
      }
      if (event.type === 'navigated' && held.has(tabId)) void arm(tabId).catch(() => {})
    },
    disableAll: async () => {
      for (const tabId of [...held]) await disable(tabId)
    },
    dispose: () => {
      disposed = true
      offMessage()
      for (const tabId of [...held]) {
        held.delete(tabId)
        deps.cdp.release(tabId)
      }
    }
  }
}
