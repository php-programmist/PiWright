import { vi } from 'vitest'
import type { PiWrightApi, Settings, SettingsPatch } from '../../shared/ipc-contracts'

export interface PiwrightMock {
  api: Partial<PiWrightApi>
  activateProjectSessions: ReturnType<typeof vi.fn>
  setSettings: ReturnType<typeof vi.fn>
}

export function installPiwrightMock(seed?: Partial<Settings>): PiwrightMock {
  const activateProjectSessions = vi.fn((_key: string) => {
    return Promise.resolve({ sessionFiles: [] })
  })
  let base: Settings = { ...(seed ?? {}) } as Settings
  const setSettings = vi.fn((patch: SettingsPatch) => {
    base = { ...base, ...patch } as Settings
    return Promise.resolve(base)
  })
  const api: Partial<PiWrightApi> = { activateProjectSessions, setSettings }
  ;(globalThis as { window?: unknown }).window = { piwright: api }
  return { api, activateProjectSessions, setSettings }
}
