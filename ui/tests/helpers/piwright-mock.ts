import { vi } from 'vitest'
import type { PiWrightApi } from '../../shared/ipc-contracts'

export interface PiwrightMock {
  api: Partial<PiWrightApi>
  activateProjectSessions: ReturnType<typeof vi.fn>
}

export function installPiwrightMock(): PiwrightMock {
  const activateProjectSessions = vi.fn((_key: string) => {
    return Promise.resolve()
  })
  const api: Partial<PiWrightApi> = { activateProjectSessions }
  ;(globalThis as { window?: unknown }).window = { piwright: api }
  return { api, activateProjectSessions }
}