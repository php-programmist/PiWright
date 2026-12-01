import { describe, expect, it } from 'vitest'
import { handoffPromptText } from '../src/renderer/src/lib/handoff'

describe('handoffPromptText', () => {
  it('lists tool parameters with explicit values', () => {
    const text = handoffPromptText({ instructions: 'do X', model: 'p/m', thinkingLevel: 'high', project: 'core' })
    expect(text).toContain('- model: p/m')
    expect(text).toContain('- thinkingLevel: high')
    expect(text).toContain('- project: core')
  })

  it('passes modal text as an instruction, agent composes the session prompt', () => {
    const text = handoffPromptText({ instructions: 'summarize what is left to do', model: 'p/m', thinkingLevel: null, project: null })
    expect(text).toContain('The user says what to transfer: summarize what is left to do')
    expect(text).toContain('Compose the prompt parameter yourself')
    expect(text).toContain('do not copy it verbatim')
    expect(text).not.toContain('- prompt:')
  })

  it('omits unset thinking level and project, agent decides what to transfer', () => {
    const text = handoffPromptText({ instructions: '', model: 'p/m', thinkingLevel: null, project: null })
    expect(text).toContain('- thinkingLevel: <omit>')
    expect(text).toContain('- project: <omit>')
    expect(text).toContain('The user gave no instruction')
  })

  it('indents multi-line instructions', () => {
    const text = handoffPromptText({ instructions: 'line1\nline2', model: 'p/m', thinkingLevel: null, project: null })
    expect(text).toContain('transfer: line1\n  line2')
  })
})
