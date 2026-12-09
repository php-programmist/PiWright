import { describe, expect, it, vi } from 'vitest'
import type { EventBroadcaster } from '../src/main/ipc/events'
import type { UiLanguage } from '../src/shared/ipc-contracts'

const windows: Array<{ autoHideMenuBar: boolean; setMenuBarVisibility: (visible: boolean) => void }> = []
const setApplicationMenu = vi.fn()

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => windows },
  Menu: {
    setApplicationMenu: (...args: unknown[]) => setApplicationMenu(...args),
    buildFromTemplate: (template: unknown) => template
  }
}))

const { concealAppMenuBar, installAppMenu } = await import('../src/main/menu')

function withPlatform(platform: NodeJS.Platform, run: () => void): void {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform })
  try {
    run()
  } finally {
    Object.defineProperty(process, 'platform', { value: original })
  }
}

describe('concealAppMenuBar', () => {
  it('hides the bar without auto-hide so Alt cannot bring it back', () => {
    const visibility: boolean[] = []
    windows.push({
      autoHideMenuBar: true,
      setMenuBarVisibility: (visible) => visibility.push(visible)
    })
    withPlatform('win32', () => concealAppMenuBar())
    expect(windows[0]?.autoHideMenuBar).toBe(false)
    expect(visibility).toEqual([false])
    windows.length = 0
  })

  it('leaves the macOS menu bar alone', () => {
    const visibility: boolean[] = []
    windows.push({
      autoHideMenuBar: true,
      setMenuBarVisibility: (visible) => visibility.push(visible)
    })
    withPlatform('darwin', () => concealAppMenuBar())
    expect(windows[0]?.autoHideMenuBar).toBe(true)
    expect(visibility).toEqual([])
    windows.length = 0
  })

  it('keeps the application menu so accelerators stay registered', () => {
    setApplicationMenu.mockClear()
    const events = { emit: () => {} } as unknown as EventBroadcaster
    withPlatform('win32', () => installAppMenu(() => 'ru' as UiLanguage, events))
    expect(setApplicationMenu).toHaveBeenCalledOnce()
    const template = setApplicationMenu.mock.calls[0]?.[0] as Array<{ label?: string; role?: string }>
    expect(template.map((item) => item.label ?? item.role)).toEqual(['Файл', 'editMenu', 'Вид', 'windowMenu'])
  })
})
