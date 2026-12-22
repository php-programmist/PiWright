import { describe, expect, it } from 'vitest'
import { useChatStore, type Entry, type HostChat } from '../renderer/src/stores/chat'
import type { TurnUsage, UiEvent } from '../shared/agent-events'

type ResultEntry = Extract<Entry, { kind: 'result' }>
type ThinkingEntry = Extract<Entry, { kind: 'thinking' }>

function hostChat(overrides: Partial<HostChat> = {}): HostChat {
  return {
    status: null,
    entries: [],
    streaming: false,
    turnStartedAt: null,
    queue: { steering: [], followUp: [] },
    contextUsage: null,
    streamTps: null,
    retry: null,
    usageTotals: null,
    extensionStatuses: {},
    widgets: {},
    toolsHidden: false,
    muted: false,
    unread: false,
    loop: null,
    loopEnabled: false,
    loopMax: 20,
    restored: false,
    ...overrides
  }
}

function usage(overrides: Partial<TurnUsage> = {}): TurnUsage {
  return {
    inputTokens: 100,
    outputTokens: 40,
    cacheReadTokens: 60,
    cacheWriteTokens: 10,
    reasoningTokens: null,
    contextTokens: 160,
    speed: null,
    ...overrides
  }
}

function seed(hostId: string, overrides: Partial<HostChat> = {}): void {
  useChatStore.setState({ hosts: { [hostId]: hostChat(overrides) } })
}

function apply(hostId: string, event: UiEvent): void {
  useChatStore.getState().applyEvent({ hostId, event })
}

function last(hostId: string): Entry {
  const host = useChatStore.getState().hosts[hostId]
  return host.entries[host.entries.length - 1] as Entry
}

describe('chat metrics reducer', () => {
  it('turn_result appends a result entry with the usage payload and its durationMs', () => {
    seed('h-result')
    const payload = usage({ durationMs: 4321 })
    apply('h-result', { type: 'turn_result', usage: payload })
    const entry = last('h-result')
    expect(entry.kind).toBe('result')
    expect((entry as ResultEntry).usage).toEqual(payload)
    expect((entry as ResultEntry).durationMs).toBe(4321)
  })

  it('turn_result without durationMs falls back to time since turn_start', () => {
    seed('h-fallback')
    apply('h-fallback', { type: 'turn_start' })
    apply('h-fallback', { type: 'turn_result', usage: usage() })
    const entry = last('h-fallback') as ResultEntry
    expect(entry.usage).toEqual(usage())
    expect(entry.durationMs).toBeGreaterThanOrEqual(0)
    expect(entry.durationMs!).toBeLessThan(60_000)
  })

  it('stream_speed sets streamTps and tps of the open thinking entry; null keeps the last value', () => {
    seed('h-speed', { entries: [{ kind: 'thinking', id: 1, text: 'think', open: true, tps: null }] })
    apply('h-speed', { type: 'stream_speed', kind: 'thinking', tps: 12.5 })
    expect(useChatStore.getState().hosts['h-speed'].streamTps).toBe(12.5)
    expect((last('h-speed') as ThinkingEntry).tps).toBe(12.5)
    apply('h-speed', { type: 'stream_speed', kind: 'thinking', tps: null })
    expect(useChatStore.getState().hosts['h-speed'].streamTps).toBe(12.5)
    expect((last('h-speed') as ThinkingEntry).tps).toBe(12.5)
  })

  it('session_stats replaces usageTotals', () => {
    seed('h-stats')
    const tokens = { input: 1000, output: 200, cacheRead: 400, cacheWrite: 50 }
    apply('h-stats', { type: 'session_stats', tokens })
    expect(useChatStore.getState().hosts['h-stats'].usageTotals).toEqual(tokens)
  })
})