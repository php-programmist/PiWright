import { describe, expect, it } from 'vitest'
import { resolveHandoffParams, supportedThinkingLevels, type ModelLike } from '../../resources/handoff/lib/params'

const CURRENT: ModelLike = { provider: 'anthropic', id: 'claude-sonnet-4-5', reasoning: true }

function findModel(provider: string, id: string): ModelLike | undefined {
  if (provider === 'anthropic' && id === 'claude-sonnet-4-5') return { provider, id, reasoning: true }
  if (provider === 'anthropic' && id === 'claude-haiku') {
    return { provider, id, reasoning: true, thinkingLevelMap: { max: null, xhigh: null } }
  }
  if (provider === 'local' && id === 'no-reasoning') return { provider, id, reasoning: false }
  return undefined
}

describe('resolveHandoffParams', () => {
  it('resolves the model from the parameter and keeps optional fields', () => {
    const result = resolveHandoffParams(
      { prompt: ' do X ', model: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'high', project: ' core ' },
      CURRENT,
      findModel
    )
    expect(result).toEqual({
      ok: true,
      value: { prompt: 'do X', model: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'high', project: 'core' }
    })
  })

  it('falls back to the current session model and nulls', () => {
    const result = resolveHandoffParams({ prompt: 'do X' }, CURRENT, findModel)
    expect(result).toEqual({
      ok: true,
      value: { prompt: 'do X', model: 'anthropic/claude-sonnet-4-5', thinkingLevel: null, project: null }
    })
  })

  it('rejects an unknown model', () => {
    const result = resolveHandoffParams({ prompt: 'do X', model: 'anthropic/nope' }, CURRENT, findModel)
    expect(result).toEqual({ ok: false, error: 'handoff: unknown model "anthropic/nope"' })
  })

  it('rejects a malformed model key', () => {
    expect(resolveHandoffParams({ prompt: 'x', model: 'nope' }, CURRENT, findModel).ok).toBe(false)
    expect(resolveHandoffParams({ prompt: 'x', model: '/id' }, CURRENT, findModel).ok).toBe(false)
  })

  it('rejects a thinking level unsupported by the model', () => {
    const result = resolveHandoffParams({ prompt: 'x', model: 'anthropic/claude-haiku', thinkingLevel: 'max' }, CURRENT, findModel)
    expect(result.ok).toBe(false)
    const off = resolveHandoffParams({ prompt: 'x', model: 'local/no-reasoning', thinkingLevel: 'high' }, CURRENT, findModel)
    expect(off.ok).toBe(false)
    const ok = resolveHandoffParams({ prompt: 'x', model: 'local/no-reasoning', thinkingLevel: 'off' }, CURRENT, findModel)
    expect(ok).toEqual({ ok: true, value: { prompt: 'x', model: 'local/no-reasoning', thinkingLevel: 'off', project: null } })
  })

  it('rejects an empty prompt and an unknown level', () => {
    expect(resolveHandoffParams({ prompt: '  ' }, CURRENT, findModel).ok).toBe(false)
    expect(resolveHandoffParams({ prompt: 'x', thinkingLevel: 'ultra' }, CURRENT, findModel).ok).toBe(false)
  })

  it('requires a model when the session has none', () => {
    expect(resolveHandoffParams({ prompt: 'x' }, null, findModel).ok).toBe(false)
  })
})

describe('supportedThinkingLevels', () => {
  it('off only without reasoning', () => {
    expect(supportedThinkingLevels(false, undefined)).toEqual(['off'])
  })
  it('xhigh/max need an explicit mapping', () => {
    expect(supportedThinkingLevels(true, undefined)).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
    expect(supportedThinkingLevels(true, { max: 'max', xhigh: 'xhigh' })).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max'
    ])
  })
  it('null in the map forbids a level', () => {
    expect(supportedThinkingLevels(true, { low: null })).toEqual(['off', 'minimal', 'medium', 'high'])
  })
})
