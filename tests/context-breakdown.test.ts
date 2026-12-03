import { describe, expect, it } from 'vitest'
import { estimateContextBreakdown } from '../src/main/pi/context-breakdown'

describe('estimateContextBreakdown', () => {
  it('empty session: null context, zero buckets', () => {
    const b = estimateContextBreakdown([])
    expect(b.contextTokens).toBeNull()
    expect(b.userMessages).toBe(0)
    expect(b.assistantText).toBe(0)
    expect(b.assistantToolCalls).toBe(0)
    expect(b.toolResults).toBe(0)
    expect(b.other).toBe(0)
    expect(b.systemAndTools).toBe(0)
  })

  it('splits assistant text vs tool calls, counts user and toolResult', () => {
    const messages = [
      { role: 'user', content: 'x'.repeat(400) },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'y'.repeat(200) },
          { type: 'thinking', thinking: 'z'.repeat(200) },
          { type: 'toolCall', id: 't1', name: 'read', arguments: { path: '/a/b' } }
        ],
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 5000 }
      },
      { role: 'toolResult', toolCallId: 't1', content: [{ type: 'text', text: 'r'.repeat(800) }] }
    ]
    const b = estimateContextBreakdown(messages)
    expect(b.contextTokens).toBe(5000)
    expect(b.userMessages).toBe(100)
    // toolCall: name(4) + JSON args → ceil(≈30/4); text+thinking = 400 chars → 100
    expect(b.assistantText).toBe(100)
    expect(b.assistantToolCalls).toBe(Math.ceil((4 + JSON.stringify({ path: '/a/b' }).length) / 4))
    // tool results: chars/3, not chars/4
    expect(b.toolResults).toBe(Math.ceil(800 / 3))
    // no system payload → residual still lands in systemAndTools
    const messagesSum = b.userMessages + b.assistantText + b.assistantToolCalls + b.toolResults + b.other
    expect(b.systemAndTools).toBe(5000 - messagesSum)
    expect(messagesSum + b.systemAndTools).toBe(5000)
  })

  it('bashExecution, branchSummary, custom go to other', () => {
    const messages = [
      { role: 'bashExecution', command: 'ls', output: 'a'.repeat(400) },
      { role: 'branchSummary', summary: 's'.repeat(200) },
      { role: 'custom', content: 'c'.repeat(80) }
    ]
    const b = estimateContextBreakdown(messages)
    expect(b.other).toBe(Math.ceil(402 / 4) + 50 + 20)
    expect(b.contextTokens).toBeNull()
    expect(b.systemAndTools).toBe(0)
  })

  it('residual never negative', () => {
    const messages = [
      { role: 'user', content: 'x'.repeat(40000) },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'y'.repeat(40000) }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 100 }
      }
    ]
    const b = estimateContextBreakdown(messages)
    expect(b.systemAndTools).toBe(0)
    const sum = b.userMessages + b.assistantText + b.assistantToolCalls + b.toolResults + b.other + b.systemAndTools
    expect(sum).toBe(100)
  })

  it('last assistant usage wins for contextTokens', () => {
    const messages = [
      {
        role: 'assistant',
        content: [],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1000 }
      },
      {
        role: 'assistant',
        content: [],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2000 }
      }
    ]
    expect(estimateContextBreakdown(messages).contextTokens).toBe(2000)
  })

  it('ignores malformed entries', () => {
    const b = estimateContextBreakdown([null, 'str', 42, { role: 'user', content: 'hi' }])
    expect(b.userMessages).toBe(Math.ceil(2 / 4))
  })

  it('system bucket is replayed sections + tools, not the residual', () => {
    const section = 's'.repeat(400)
    const tools = [{ name: 'read', description: 'd'.repeat(20), parameters: { type: 'object' } }]
    const messages = [
      { role: 'system', content: '', sections: { preamble: section }, toolsAdded: tools, timestamp: 1 },
      { role: 'user', content: 'x'.repeat(400) },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'y'.repeat(40) }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 10000 }
      },
      { role: 'toolResult', toolCallId: 't', content: [{ type: 'text', text: 'r'.repeat(300) }] }
    ]
    const b = estimateContextBreakdown(messages)
    const system = Math.ceil((section.length + JSON.stringify(tools).length) / 4)
    expect(b.systemAndTools).toBe(system)
    expect(b.userMessages).toBe(100)
    expect(b.assistantText).toBe(10)
    expect(b.toolResults).toBe(100)
    const residual = 10000 - (system + 100 + 10 + 100)
    expect(b.other).toBe(residual)
    expect(b.systemAndTools).not.toBe(system + residual)
    expect(bucketSum(b)).toBe(10000)
  })

  it('replays section patches and tool removals once', () => {
    const added = [
      { name: 'read', description: 'abcd' },
      { name: 'bash', description: 'efgh' }
    ]
    const kept = [{ name: 'read', description: 'abcd' }]
    const messages = [
      {
        role: 'system',
        content: '',
        sections: { preamble: 'old', skills: 'keep' },
        toolsAdded: added,
        timestamp: 1
      },
      {
        role: 'system',
        content: 'note',
        sections: { preamble: 'new-text', skills: null },
        toolsRemoved: [{ name: 'bash' }],
        timestamp: 2
      },
      {
        role: 'assistant',
        content: [],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 5000 }
      }
    ]
    const b = estimateContextBreakdown(messages)
    const chars = 'note'.length + 'new-text'.length + JSON.stringify(kept).length
    expect(b.systemAndTools).toBe(Math.ceil(chars / 4))
    expect(bucketSum(b)).toBe(5000)
  })

  it('does not shrink the system bucket when message estimates exceed context', () => {
    const section = 's'.repeat(40)
    const messages = [
      { role: 'system', content: '', sections: { preamble: section }, timestamp: 1 },
      { role: 'toolResult', content: 'r'.repeat(300) },
      {
        role: 'assistant',
        content: [],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 50 }
      }
    ]
    const b = estimateContextBreakdown(messages)
    expect(b.systemAndTools).toBe(10)
    expect(bucketSum(b)).toBe(50)
    expect(b.toolResults + b.other + b.userMessages + b.assistantText + b.assistantToolCalls).toBe(40)
  })
})

function bucketSum(b: {
  userMessages: number
  assistantText: number
  assistantToolCalls: number
  toolResults: number
  other: number
  systemAndTools: number
}): number {
  return b.userMessages + b.assistantText + b.assistantToolCalls + b.toolResults + b.other + b.systemAndTools
}
