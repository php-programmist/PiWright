import { describe, expect, it } from 'vitest'
import { handoffPromptText } from '../src/renderer/src/lib/handoff'

describe('handoffPromptText', () => {
  it('lists tool parameters with explicit values', () => {
    const text = handoffPromptText({ instructions: 'do X', model: 'p/m', thinkingLevel: 'high', project: 'core' })
    expect(text).toContain('- prompt: do X')
    expect(text).toContain('- model: p/m')
    expect(text).toContain('- thinkingLevel: high')
    expect(text).toContain('- project: core')
  })

  it('omits unset thinking level and project, composes prompt by the agent', () => {
    const text = handoffPromptText({ instructions: '', model: 'p/m', thinkingLevel: null, project: null })
    expect(text).toContain('- thinkingLevel: <omit>')
    expect(text).toContain('- project: <omit>')
    expect(text).toContain('compose it yourself')
  })

  it('indents multi-line instructions into the prompt parameter', () => {
    const text = handoffPromptText({ instructions: 'line1\nline2', model: 'p/m', thinkingLevel: null, project: null })
    expect(text).toContain('- prompt: line1\n  line2')
  })
})
