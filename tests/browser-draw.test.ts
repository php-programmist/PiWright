import { describe, expect, it } from 'vitest'
import { createBrowserDraw, pngSize } from '../src/main/browser/browser-draw'
import type { DrawBrowser, DrawCdp } from '../src/main/browser/browser-draw'
import type { BrowserCaptureClip } from '../src/shared/ipc-contracts'

function pngBase64(width: number, height: number): string {
  const buf = Buffer.alloc(24)
  buf.set([137, 80, 78, 71, 13, 10, 26, 10])
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf.toString('base64')
}

function harness(opts: {
  shown?: string | null
  known?: boolean
  hold?: boolean
  onCommand?: (method: string, params: Record<string, unknown> | undefined) => unknown
}): {
  draw: ReturnType<typeof createBrowserDraw>
  calls: Array<{ method: string; params: Record<string, unknown> | undefined }>
  holds: number
  releases: number
} {
  const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = []
  let holds = 0
  let releases = 0
  const cdp: DrawCdp = {
    hold: () => {
      if (opts.hold === false) return false
      holds += 1
      return true
    },
    release: () => {
      releases += 1
    },
    sendCommand: (tabId, method, params) => {
      if (tabId !== 't1') return Promise.reject(new Error('wrong tab'))
      calls.push({ method, params })
      if (opts.onCommand !== undefined) return Promise.resolve(opts.onCommand(method, params))
      if (method === 'Page.captureScreenshot') return Promise.resolve({ data: pngBase64(200, 100) })
      if (method === 'Page.getLayoutMetrics') return Promise.resolve({ cssLayoutViewport: { clientWidth: 100, clientHeight: 50 } })
      return Promise.resolve({})
    }
  }
  const browser: DrawBrowser = {
    webContentsOf: () => (opts.known === false ? null : {}),
    shownTabId: () => (opts.shown === undefined ? 't1' : opts.shown)
  }
  return {
    draw: createBrowserDraw({ cdp, browser }, { timeoutMs: 50 }),
    calls,
    get holds() {
      return holds
    },
    get releases() {
      return releases
    }
  }
}

describe('browser draw capture', () => {
  it('reads png size from the IHDR', () => {
    expect(pngSize(pngBase64(320, 180))).toEqual({ width: 320, height: 180 })
    expect(pngSize('not-a-png')).toBeNull()
  })

  it('returns the viewport png and one multiplier', async () => {
    const h = harness({})
    const res = await h.draw.capture('t1', null)
    expect(res).toEqual({ ok: true, error: null, data: pngBase64(200, 100), width: 200, height: 100, multiplier: 2 })
    expect(h.calls.map((c) => c.method)).toEqual(['Page.captureScreenshot', 'Page.getLayoutMetrics'])
    expect(h.calls[0]?.params).toEqual({ format: 'png' })
    expect(h.holds).toBe(1)
    expect(h.releases).toBe(1)
  })

  it('passes clip through and still releases', async () => {
    const clip: BrowserCaptureClip = { x: 1, y: 2, width: 3, height: 4, scale: 1 }
    const h = harness({})
    const res = await h.draw.capture('t1', clip)
    expect(res.ok).toBe(true)
    expect(h.calls[0]).toEqual({ method: 'Page.captureScreenshot', params: { format: 'png', clip } })
    expect(h.releases).toBe(1)
  })

  it('rejects a hidden or unknown tab without calling CDP', async () => {
    const hidden = harness({ shown: null })
    expect(await hidden.draw.capture('t1', null)).toMatchObject({ ok: false, error: 'Tab is not visible' })
    expect(hidden.calls).toEqual([])
    expect(hidden.holds).toBe(0)

    const unknown = harness({ known: false })
    expect(await unknown.draw.capture('t1', null)).toMatchObject({ ok: false, error: 'Unknown tab' })
    expect(unknown.holds).toBe(0)
  })

  it('releases the debugger when the screenshot times out', async () => {
    const h = harness({
      onCommand: (method) => {
        if (method === 'Page.captureScreenshot') return new Promise(() => {})
        return {}
      }
    })
    const res = await h.draw.capture('t1', null)
    expect(res).toMatchObject({ ok: false, error: 'Screenshot timed out' })
    expect(h.releases).toBe(1)
  })

  it('reports a missing debugger without capturing', async () => {
    const h = harness({ hold: false })
    expect(await h.draw.capture('t1', null)).toMatchObject({ ok: false, error: 'Browser debugger is not available' })
    expect(h.calls).toEqual([])
    expect(h.releases).toBe(0)
  })
})
