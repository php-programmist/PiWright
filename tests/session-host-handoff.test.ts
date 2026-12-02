import { describe, expect, it } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import { SessionHost } from '../src/main/pi/session-host'
import type { PiBackend } from '../src/main/pi/backends/types'
import type { CreateBackendResult } from '../src/main/pi/backends/factory'
import { DEFAULT_SETTINGS } from '../src/main/settings/settings'
import { ScriptedChild } from './helpers/fake-child'

const SETTINGS = { ...DEFAULT_SETTINGS }
const PROJECT = { kind: 'native' as const, dir: 'C:\\proj' }
const PARENT_FILE = 'C:\\proj\\parent.jsonl'
const CHILD_FILE = 'C:\\proj\\child.jsonl'

function handshakeData(sessionFile: string): Record<string, unknown> {
  return {
    sessionId: 's-1',
    sessionFile,
    model: { provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: ['text'] },
    thinkingLevel: 'off',
    autoCompactionEnabled: false
  }
}

describe('SessionHost handoff lineage', () => {
  it('sends new_session with parentSession before the handshake and tracks the new file', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'new_session') return { cancelled: false }
      if (type === 'get_state') return handshakeData(CHILD_FILE)
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      return null
    })
    const backend: PiBackend = {
      displayName: 'fake',
      spawner: async () => child as unknown as ChildProcess
    }
    const created: CreateBackendResult = { backend, error: null }
    const host = new SessionHost(() => SETTINGS, { onEvent: () => {}, onStatus: () => {}, onHandoffRequest: () => {}, onBrowserOpenPanel: () => {} }, PROJECT, {
      createBackend: async () => created,
      installExtensions: async () => [],
      parentSessionFile: PARENT_FILE
    })
    await host.ensureStarted()
    const types = child.sent.map((c) => c['type'])
    expect(types).toContain('new_session')
    expect(types.indexOf('new_session')).toBeLessThan(types.indexOf('get_state'))
    const newSession = child.sent.find((c) => c['type'] === 'new_session')
    expect(newSession?.['parentSession']).toBe(PARENT_FILE)
    expect(host.lastStatus()?.sessionFile).toBe(CHILD_FILE)
    host.dispose()
  })

  it('without parentSessionFile no new_session is sent', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData(CHILD_FILE)
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      return null
    })
    const backend: PiBackend = {
      displayName: 'fake',
      spawner: async () => child as unknown as ChildProcess
    }
    const created: CreateBackendResult = { backend, error: null }
    const host = new SessionHost(() => SETTINGS, { onEvent: () => {}, onStatus: () => {}, onHandoffRequest: () => {}, onBrowserOpenPanel: () => {} }, PROJECT, {
      createBackend: async () => created,
      installExtensions: async () => []
    })
    await host.ensureStarted()
    expect(child.sent.some((c) => c['type'] === 'new_session')).toBe(false)
    host.dispose()
  })
})
