import { afterEach, describe, expect, it, vi } from 'vitest'
import { turnElapsedMs, useChatStore, type Entry, type HostChat } from '../renderer/src/stores/chat'
import type { ExtensionDialog, TurnUsage, UiEvent } from '../shared/agent-events'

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

function dialog(): ExtensionDialog {
  return { kind: 'confirm', title: 'Run?', message: null, timeoutMs: null }
}

afterEach(() => {
  vi.useRealTimers()
})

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

  it('an open dialog freezes the elapsed time', () => {
    vi.useFakeTimers()
    seed('h-freeze')
    vi.setSystemTime(1_000)
    apply('h-freeze', { type: 'turn_start' })
    vi.setSystemTime(1_500)
    apply('h-freeze', { type: 'dialog_open', id: 'd1', dialog: dialog() })
    const entries = useChatStore.getState().hosts['h-freeze'].entries
    const atOpen = turnElapsedMs(entries, 1_000, 1_500)
    expect(atOpen).toBeGreaterThan(0)
    expect(turnElapsedMs(entries, 1_000, 1_500 + 5_000)).toBe(atOpen)
  })

  it('an answered dialog removes its wait from the total', () => {
    vi.useFakeTimers()
    seed('h-answered')
    vi.setSystemTime(1_000)
    apply('h-answered', { type: 'turn_start' })
    vi.setSystemTime(2_000)
    apply('h-answered', { type: 'dialog_open', id: 'd1', dialog: dialog() })
    vi.setSystemTime(5_000)
    apply('h-answered', { type: 'dialog_answered', id: 'd1', by: 'pc' })
    const entries = useChatStore.getState().hosts['h-answered'].entries
    const closed = entries.find((e) => e.kind === 'dialog')
    expect(closed?.kind === 'dialog' ? closed.closedAt : null).toBe(5_000)
    expect(turnElapsedMs(entries, 1_000, 7_000)).toBe(7_000 - 1_000 - 3_000)
  })

  it('turn_result without durationMs excludes the dialog wait', () => {
    vi.useFakeTimers()
    seed('h-wait')
    vi.setSystemTime(1_000)
    apply('h-wait', { type: 'turn_start' })
    vi.setSystemTime(2_000)
    apply('h-wait', { type: 'dialog_open', id: 'd1', dialog: dialog() })
    vi.setSystemTime(5_000)
    apply('h-wait', { type: 'dialog_answered', id: 'd1', by: 'phone' })
    vi.setSystemTime(7_000)
    apply('h-wait', { type: 'turn_result', usage: usage() })
    const entry = last('h-wait') as ResultEntry
    expect(entry.durationMs).toBe(3_000)
    expect(entry.durationMs!).toBeLessThan(7_000 - 1_000)
    expect(entry.durationMs!).toBeGreaterThanOrEqual(0)
  })

  it('a dialog opened before turn_start subtracts no more than the turn itself', () => {
    const entries: Entry[] = [
      { kind: 'dialog', id: 1, dialogId: 'd1', dialog: dialog(), receipt: null, openedAt: 500, closedAt: null }
    ]
    expect(turnElapsedMs(entries, 1_000, 1_200)).toBe(0)
    expect(turnElapsedMs(entries, 1_000, 1_200)).toBeGreaterThanOrEqual(0)
  })
})