import { describe, expect, it } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import { DEFAULT_SETTINGS } from '../src/main/settings/settings'
import type { Settings } from '../src/shared/ipc-contracts'
import { SessionHost } from '../src/main/pi/session-host'
import type { SessionHostListener, SessionHostOptions } from '../src/main/pi/session-host'
import type { PiBackend } from '../src/main/pi/backends/types'
import type { CreateBackendResult } from '../src/main/pi/backends/factory'
import { ScriptedChild } from './helpers/fake-child'

const PROJECT = { kind: 'native' as const, dir: 'C:\\proj' }
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function model(key: string): Record<string, unknown> {
  const [provider, ...rest] = key.split('/')
  return { provider, id: rest.join('/'), name: rest.join('/'), contextWindow: 1000, reasoning: true, input: ['text'] }
}

/** pi: уровни зависят от модели, `set_model` клампит уровень к ближайшему поддерживаемому. */
function makePiLikeChild(state: { model: string; level: string; levels: Map<string, string[]> }): ScriptedChild {
  return new ScriptedChild((type, fields) => {
    if (type === 'get_state') {
      return {
        sessionId: 's-1',
        sessionFile: 'C:\\proj\\.pi\\sessions\\child.jsonl',
        model: model(state.model),
        thinkingLevel: state.level,
        autoCompactionEnabled: false
      }
    }
    if (type === 'get_available_models') return { models: [...state.levels.keys()].map(model) }
    if (type === 'get_commands') return { commands: [] }
    if (type === 'get_available_thinking_levels') return { levels: state.levels.get(state.model) ?? [] }
    if (type === 'set_model') {
      state.model = `${fields['provider']}/${fields['modelId']}`
      const levels = state.levels.get(state.model) ?? []
      if (!levels.includes(state.level)) {
        const idx = LEVELS.indexOf(state.level)
        let best = levels[0] ?? 'off'
        let bestDist = Number.MAX_SAFE_INTEGER
        for (const candidate of levels) {
          const dist = Math.abs(LEVELS.indexOf(candidate) - idx)
          if (dist < bestDist) {
            bestDist = dist
            best = candidate
          }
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

function makeHost(child: ScriptedChild, settings: Settings, hostOpts: Partial<SessionHostOptions>): SessionHost {
  const listener: SessionHostListener = { onEvent: () => {}, onStatus: () => {}, onHandoffRequest: () => {}, onBrowserOpenPanel: () => {} }
  const backend: PiBackend = { displayName: 'fake', spawner: async () => child as unknown as ChildProcess }
  const created: CreateBackendResult = { backend, error: null }
  return new SessionHost(() => settings, listener, PROJECT, {
    createBackend: async () => created,
    installExtensions: async () => [],
    ...hostOpts
  })
}

describe('handoff thinking level override', () => {
  it('explicit level wins over the level remembered for the target model', async () => {
    const state = {
      model: 'a/default',
      level: 'off',
      levels: new Map([
        ['a/default', ['off', 'medium']],
        ['b/target', ['off', 'low', 'medium']]
      ])
    }
    const child = makePiLikeChild(state)
    const settings: Settings = { ...DEFAULT_SETTINGS, thinkingLevelByModel: { 'b/target': 'medium' } }
    const host = makeHost(child, settings, {
      initialModel: 'b/target',
      initialThinkingLevel: 'low'
    })
    await host.ensureStarted()
    expect(state.model).toBe('b/target')
    expect(state.level).toBe('low')
    expect(host.lastStatus()?.thinkingLevel).toBe('low')
    host.dispose()
  })

  it('explicit level unsupported by the target model falls back to the remembered one', async () => {
    const state = {
      model: 'a/default',
      level: 'medium',
      levels: new Map([
        ['a/default', ['off', 'medium']],
        ['b/target', ['off', 'medium']]
      ])
    }
    const child = makePiLikeChild(state)
    const settings: Settings = { ...DEFAULT_SETTINGS, thinkingLevelByModel: { 'b/target': 'medium' } }
    const host = makeHost(child, settings, {
      initialModel: 'b/target',
      initialThinkingLevel: 'xhigh'
    })
    await host.ensureStarted()
    expect(state.model).toBe('b/target')
    expect(state.level).toBe('medium')
    expect(host.lastStatus()?.thinkingLevel).toBe('medium')
    host.dispose()
  })
})
