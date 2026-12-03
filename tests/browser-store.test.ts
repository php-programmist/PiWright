import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserTabInfo } from '../src/shared/ipc-contracts'
import { AGENT_ACTIVE_MS, useBrowserStore } from '../src/renderer/src/stores/browser'

function tab(id: string): BrowserTabInfo {
  return {
    id,
    url: 'https://example.com/',
    title: id,
    favicon: null,
    audio: false,
    muted: false,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    profileId: 'default',
    zoomLevel: 0,
    devToolsOpen: false,
    inspecting: false
  }
}

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  useBrowserStore.setState({ tabs: [], activeId: null })
})

describe('browser agent activity badge', () => {
  it('marks a background tab and clears it 20s after the last command', () => {
    vi.useFakeTimers()
    const store = useBrowserStore.getState()
    store.setTabs([tab('shown'), tab('background')])
    store.setActive('shown')
    store.markAgentActive('background')
    const marked = useBrowserStore.getState()
    expect(marked.tabs.find((entry) => entry.id === 'background')?.agentActive).toBe(true)
    expect(marked.tabs.find((entry) => entry.id === 'shown')?.agentActive).toBeUndefined()
    vi.advanceTimersByTime(AGENT_ACTIVE_MS - 1)
    expect(useBrowserStore.getState().tabs.find((entry) => entry.id === 'background')?.agentActive).toBe(true)
    store.markAgentActive('background')
    vi.advanceTimersByTime(AGENT_ACTIVE_MS - 1)
    expect(useBrowserStore.getState().tabs.find((entry) => entry.id === 'background')?.agentActive).toBe(true)
    vi.advanceTimersByTime(1)
    expect(useBrowserStore.getState().tabs.find((entry) => entry.id === 'background')?.agentActive).toBe(false)
  })

  it('drops the pending clear when the tab closes so a later mark is not cut short', () => {
    vi.useFakeTimers()
    const store = useBrowserStore.getState()
    store.setTabs([tab('t1')])
    store.markAgentActive('t1')
    vi.advanceTimersByTime(15_000)
    store.applyEvent('t1', { type: 'closed' })
    store.setTabs([tab('t1')])
    store.markAgentActive('t1')
    vi.advanceTimersByTime(6_000)
    expect(useBrowserStore.getState().tabs[0]?.agentActive).toBe(true)
    vi.advanceTimersByTime(AGENT_ACTIVE_MS)
    expect(useBrowserStore.getState().tabs[0]?.agentActive).toBe(false)
  })
})
