import { describe, expect, it } from 'vitest'
import { bashCommand, editTexts, fullCommand, iconForTool, shikiLanguage, terminalTitle, toolHeader } from '../renderer/src/lib/tool-blocks'
import type { ToolCall } from '../shared/agent-events'

function call(name: string, args: Record<string, unknown>): ToolCall {
  return { id: 'c1', name, args, parentToolCallId: null }
}

describe('iconForTool', () => {
  it('maps builtin tools, unknown → wrench', () => {
    expect(iconForTool('read')).toBe('📖')
    expect(iconForTool('edit')).toBe('✏️')
    expect(iconForTool('write')).toBe('✏️')
    expect(iconForTool('bash')).toBe('⚡')
    expect(iconForTool('ask_question')).toBe('❓')
    expect(iconForTool('web_search')).toBe('🔧')
  })
})

describe('bashCommand', () => {
  it('non-bash tool → null', () => {
    expect(bashCommand(call('read', { path: 'a.ts' }))).toBeNull()
  })

  it('bash with empty or whitespace command → null', () => {
    expect(bashCommand(call('bash', { command: '' }))).toBeNull()
    expect(bashCommand(call('bash', { command: '   ' }))).toBeNull()
  })

  it('bash with command → command', () => {
    expect(bashCommand(call('bash', { command: 'ls -la' }))).toBe('ls -la')
  })
})

describe('fullCommand', () => {
  it('bash → command', () => {
    expect(fullCommand(call('bash', { command: 'ls' }))).toBe('ls')
  })

  it('non-bash with empty args → null', () => {
    expect(fullCommand(call('read', {}))).toBeNull()
  })

  it('non-bash with args → pretty JSON', () => {
    expect(fullCommand(call('read', { path: 'a.ts' }))).toBe('{\n  "path": "a.ts"\n}')
  })
})

describe('terminalTitle', () => {
  it('collapses whitespace and prefixes bash:', () => {
    expect(terminalTitle('npm run  build\n&& lint')).toBe('bash: npm run build && lint')
  })
})

describe('toolHeader', () => {
  it('bash → command title, empty detail', () => {
    expect(toolHeader(call('bash', { command: 'ls -la' }))).toEqual({ icon: '⚡', title: 'bash: ls -la', detail: '' })
  })

  it('file tool with path → path as detail', () => {
    expect(toolHeader(call('read', { path: 'src/a.ts' }))).toEqual({ icon: '📖', title: 'read', detail: 'src/a.ts' })
  })

  it('tool without path → compact args JSON', () => {
    const header = toolHeader(call('read', { offset: 3 }))
    expect(header.title).toBe('read')
    expect(header.detail).toBe('{"offset":3}')
  })

  it('ask_question lists question headers', () => {
    expect(toolHeader(call('ask_question', { questions: [{ header: 'Scope' }, { header: 'Tests' }] }))).toEqual({
      icon: '❓',
      title: 'ask_question',
      detail: '2 question(s): Scope, Tests'
    })
  })

  it('ask_question without headers counts questions', () => {
    expect(toolHeader(call('ask_question', { questions: [{ header: '  ' }] })).detail).toBe('1 question(s)')
    expect(toolHeader(call('ask_question', {})).detail).toBe('0 question(s)')
  })
})

describe('editTexts', () => {
  it('non-edit tool → null', () => {
    expect(editTexts(call('write', { path: 'a' }))).toBeNull()
  })

  it('edits not an array → null', () => {
    expect(editTexts(call('edit', { edits: 'x' }))).toBeNull()
  })

  it('empty edits → null', () => {
    expect(editTexts(call('edit', { edits: [] }))).toBeNull()
  })

  it('joins old/new texts with the separator', () => {
    const texts = editTexts(call('edit', { edits: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'd' }] }))
    expect(texts).toEqual(['a\n⋯\nc', 'b\n⋯\nd'])
  })
})

describe('shikiLanguage', () => {
  it('maps aliases and casing', () => {
    expect(shikiLanguage('kt')).toBe('kt')
    expect(shikiLanguage('TypeScript')).toBe('ts')
    expect(shikiLanguage('shell')).toBe('sh')
    expect(shikiLanguage('md')).toBe('md')
  })

  it('null and unknown → txt', () => {
    expect(shikiLanguage(null)).toBe('txt')
    expect(shikiLanguage('rust')).toBe('txt')
  })
})