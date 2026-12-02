import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import type { PiStatus } from '../src/shared/ipc-contracts'
import { DEFAULT_SETTINGS } from '../src/main/settings/settings'
import type { Settings } from '../src/shared/ipc-contracts'
import { SessionHost } from '../src/main/pi/session-host'
import type { SessionHostListener, SessionHostOptions } from '../src/main/pi/session-host'
import type { PiBackend } from '../src/main/pi/backends/types'
import type { CreateBackendResult } from '../src/main/pi/backends/factory'
import { ScriptedChild } from './helpers/fake-child'
import { setDaemonClientForTests } from '../src/main/daemon/client'

const PROJECT = { kind: 'native' as const, dir: 'C:\\proj' }

function handshakeData(sessionFile: string, model: Record<string, unknown>, thinkingLevel: string): Record<string, unknown> {
  return {
    sessionId: 's-1',
    sessionFile,
    model,
    thinkingLevel,
    autoCompactionEnabled: false
  }
}

/** Реалистичный pi: уровни по моделям, кламп на set_model (ближайший поддерживаемый),
 *  пер-модельных оверрайдов в pi-настройках нет — уровень переносится как есть. */
function makePiLikeChild(state: {
  model: Record<string, unknown>
  level: string
  levelsByModel: Map<string, string[]>
}): ScriptedChild {
  return new ScriptedChild((type, fields) => {
    if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\flow.jsonl', state.model, state.level)
    if (type === 'get_available_models') {
      return { models: [...state.levelsByModel.keys()].map((key) => {
        const [provider, ...rest] = key.split('/')
        return { provider, id: rest.join('/'), name: rest.join('/'), contextWindow: 1000, reasoning: true, input: ['text'] }
      }) }
    }
    if (type === 'get_commands') return { commands: [] }
    if (type === 'get_available_thinking_levels') {
      const key = `${state.model['provider']}/${state.model['id']}`
      return { levels: state.levelsByModel.get(key) ?? [] }
    }
    if (type === 'set_model') {
      const key = `${fields['provider']}/${fields['modelId']}`
      const [provider, ...rest] = key.split('/')
      state.model = { provider, id: rest.join('/'), name: rest.join('/'), contextWindow: 1000, reasoning: true, input: ['text'] }
      const levels = state.levelsByModel.get(key) ?? []
      if (!levels.includes(state.level)) {
        const order = ['off', 'minimal', 'low', 'medium', 'high', 'max']
        const idx = order.indexOf(state.level)
        let best = levels[0] ?? 'off'
        let bestDist = Number.MAX_SAFE_INTEGER
        for (const candidate of levels) {
          const dist = Math.abs(order.indexOf(candidate) - idx)
          if (dist < bestDist) { bestDist = dist; best = candidate }
        }
        state.level = best
      }
      return null
    }
    if (type === 'set_thinking_level') {
      state.level = String(fields['level'])
      return null
    }
    return null
  })
}

function makeHost(
  children: ScriptedChild[],
  settings: Settings,
  hostOpts: Partial<SessionHostOptions> = {}
): { host: SessionHost; statuses: PiStatus[] } {
  const statuses: PiStatus[] = []
  const listener: SessionHostListener = {
    onEvent: () => {},
    onStatus: (s) => statuses.push(s),
    onHandoffRequest: () => {}, onBrowserOpenPanel: () => {}
  }
  const backend: PiBackend = {
    displayName: 'fake',
    spawner: async () => children.shift() as unknown as ChildProcess
  }
  const created: CreateBackendResult = { backend, error: null }
  const host = new SessionHost(() => settings, listener, PROJECT, {
    createBackend: async () => created,
    installExtensions: async () => [],
    ...hostOpts
  })
  return { host, statuses }
}

describe('thinking level per model — full user flow', () => {
  beforeEach(() => { setDaemonClientForTests(null) })
  afterEach(() => { setDaemonClientForTests(null) })

  it('GLM->max, Qwen->medium, back to GLM restores max', async () => {
    const glmLevels = ['low', 'high', 'max']
    const qwenLevels = ['off', 'minimal', 'low', 'medium', 'high']
    const state = {
      model: { provider: 'spark41', id: 'GLM-5.3-Flash', name: 'GLM', contextWindow: 1000, reasoning: true, input: ['text'] },
      level: 'high',
      levelsByModel: new Map([
        ['spark41/GLM-5.3-Flash', glmLevels],
        ['spark/qwen3.8-flash-next', qwenLevels]
      ])
    }
    const child = makePiLikeChild(state)
    const settings: Settings = { ...DEFAULT_SETTINGS, thinkingLevelByModel: {} }
    const { host, statuses } = makeHost([child], settings, {
      onThinkingLevelChosen: (modelKey, level) => {
        settings.thinkingLevelByModel = { ...settings.thinkingLevelByModel, [modelKey]: level }
      }
    })
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'ready' && s.model === 'spark41/GLM-5.3-Flash')).toBe(true)
    })

    await host.setThinkingLevel('max')
    expect(settings.thinkingLevelByModel['spark41/GLM-5.3-Flash']).toBe('max')

    await host.setModel('spark/qwen3.8-flash-next')
    await vi.waitFor(() => {
      expect(statuses.at(-1)?.model).toBe('spark/qwen3.8-flash-next')
    })
    await host.setThinkingLevel('medium')
    expect(settings.thinkingLevelByModel['spark/qwen3.8-flash-next']).toBe('medium')

    await host.setModel('spark41/GLM-5.3-Flash')
    await vi.waitFor(() => {
      expect(statuses.at(-1)?.model).toBe('spark41/GLM-5.3-Flash')
      expect(statuses.at(-1)?.thinkingLevel).toBe('max')
    })
    host.dispose()
  })

  it('lazy session (no process): switching models shows the level remembered for each model', async () => {
    const settings: Settings = { ...DEFAULT_SETTINGS, thinkingLevelByModel: {} }
    const { host, statuses } = makeHost([], settings, {
      initialModel: 'spark41/GLM-5.3-Flash',
      onThinkingLevelChosen: (modelKey, level) => {
        settings.thinkingLevelByModel = { ...settings.thinkingLevelByModel, [modelKey]: level }
      }
    })
    await host.setThinkingLevel('max')
    expect(settings.thinkingLevelByModel['spark41/GLM-5.3-Flash']).toBe('max')

    await host.setModel('spark/qwen3.8-flash-next')
    await host.setThinkingLevel('medium')
    expect(settings.thinkingLevelByModel['spark/qwen3.8-flash-next']).toBe('medium')

    await host.setModel('spark41/GLM-5.3-Flash')
    expect(statuses.at(-1)?.thinkingLevel).toBe('max')

    await host.setModel('spark/qwen3.8-flash-next')
    expect(statuses.at(-1)?.thinkingLevel).toBe('medium')
    host.dispose()
  })
})
