/** Viewport screenshot for the Draw overlay. Capture hangs when the tab view is detached
 *  (spec journal: Page.captureScreenshot on a removed child view), so a hidden tab is rejected
 *  before any CDP call. Multiplier is image px / CSS viewport px — DPR and zoom in one number. */
import type { BrowserCaptureClip, BrowserCaptureResult } from '../../shared/ipc-contracts'
import { frameMultiplier } from '../../shared/draw-frame'
import { errorMessage } from '../../shared/errors'

const FAIL = (error: string): BrowserCaptureResult => ({ ok: false, error, data: '', width: 0, height: 0, multiplier: 1 })

export interface DrawCdp {
  hold(tabId: string): boolean
  release(tabId: string): void
  sendCommand(tabId: string, method: string, params?: Record<string, unknown>): Promise<unknown>
}

export interface DrawBrowser {
  webContentsOf(id: string): unknown
  shownTabId(): string | null
}

export interface BrowserDraw {
  capture(tabId: string, clip: BrowserCaptureClip | null): Promise<BrowserCaptureResult>
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Screenshot timed out')), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

export function pngSize(base64: string): { width: number; height: number } | null {
  const payload = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(Buffer.from(payload, 'base64'))
  } catch {
    return null
  }
  if (bytes.length < 24) return null
  const sig = [137, 80, 78, 71, 13, 10, 26, 10]
  for (let i = 0; i < sig.length; i++) if (bytes[i] !== sig[i]) return null
  const width = (bytes[16] ?? 0) * 16777216 + (bytes[17] ?? 0) * 65536 + (bytes[18] ?? 0) * 256 + (bytes[19] ?? 0)
  const height = (bytes[20] ?? 0) * 16777216 + (bytes[21] ?? 0) * 65536 + (bytes[22] ?? 0) * 256 + (bytes[23] ?? 0)
  if (width <= 0 || height <= 0) return null
  return { width, height }
}

function screenshotData(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null
  const data = (value as { data?: unknown }).data
  return typeof data === 'string' && data.length > 0 ? data : null
}

function cssViewportSize(value: unknown): { width: number; height: number } | null {
  if (value === null || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const box = raw['cssLayoutViewport'] ?? raw['cssVisualViewport'] ?? raw['layoutViewport']
  if (box === null || typeof box !== 'object') return null
  const width = (box as Record<string, unknown>)['clientWidth']
  const height = (box as Record<string, unknown>)['clientHeight']
  if (typeof width !== 'number' || typeof height !== 'number' || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null
  }
  return { width, height }
}

export function createBrowserDraw(
  deps: { cdp: DrawCdp; browser: DrawBrowser },
  options?: { timeoutMs?: number }
): BrowserDraw {
  const timeoutMs = options?.timeoutMs ?? 8000
  return {
    async capture(tabId, clip) {
      if (deps.browser.webContentsOf(tabId) === null) return FAIL('Unknown tab')
      if (deps.browser.shownTabId() !== tabId) return FAIL('Tab is not visible')
      if (!deps.cdp.hold(tabId)) return FAIL('Browser debugger is not available')
      try {
        const params: Record<string, unknown> = { format: 'png' }
        if (clip !== null) params['clip'] = clip
        const shot = await withTimeout(deps.cdp.sendCommand(tabId, 'Page.captureScreenshot', params), timeoutMs)
        const data = screenshotData(shot)
        if (data === null) return FAIL('Screenshot failed')
        const size = pngSize(data)
        if (size === null) return FAIL('Screenshot is not a PNG')
        let multiplier = 1
        try {
          const metrics = await withTimeout(deps.cdp.sendCommand(tabId, 'Page.getLayoutMetrics', {}), timeoutMs)
          const css = cssViewportSize(metrics)
          multiplier = css === null ? 1 : frameMultiplier(size.width, css.width) ?? 1
        } catch {
          multiplier = 1
        }
        return { ok: true, error: null, data, width: size.width, height: size.height, multiplier }
      } catch (err) {
        return FAIL(errorMessage(err))
      } finally {
        deps.cdp.release(tabId)
      }
    }
  }
}
