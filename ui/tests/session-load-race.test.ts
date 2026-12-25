import { describe, expect, it, vi } from 'vitest'
import { useSessionsStore } from '../renderer/src/stores/sessions'
import { useTabsStore } from '../renderer/src/stores/tabs'
import type { PiStatus, ProjectEntry, Settings } from '../shared/ipc-contracts'
import { installPiwrightMock } from './helpers/piwright-mock'

const projA: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj-a' }
const keyA = 'native\u0000D:/tmp/proj-a'

function status(hostId: string): PiStatus {
  return {
    hostId,
    state: 'ready',
    backend: 'native',
    model: null,
    sessionId: null,
    sessionFile: 's1.jsonl',
    error: null,
    models: [],
    thinkingLevels: [],
    thinkingLevel: null,
    project: projA,
    title: 't',
    dot: 'idle'
  }
}

describe('session load race', () => {
  it('keeps a session row that arrived while load() was in flight', async () => {
    useSessionsStore.setState({ active: [], activeHostId: null, settings: null, projects: [] })
    useTabsStore.setState({ activeProjectKey: null, byProject: {}, mru: [], pendingActiveSession: {} })
    const mock = installPiwrightMock()
    let resolveList: (value: { active: unknown[] }) => void = () => {}
    const api = window.piwright as unknown as Record<string, unknown>
    api['listSessions'] = vi.fn(() => new Promise((resolve) => (resolveList = resolve)))
    api['getSettings'] = vi.fn(() =>
      Promise.resolve({
        projects: [projA],
        projectTabs: {},
        lastProjectKey: keyA,
        kanbanEnabled: false,
        projectAdvanced: {},
        expandedProjects: {}
      } as unknown as Settings)
    )
    api['sessionHistory'] = vi.fn(() => Promise.resolve([]))
    void mock
    const loading = useSessionsStore.getState().load()
    useSessionsStore.getState().applyStatus(status('h1'))
    resolveList({ active: [] })
    await loading
    expect(useSessionsStore.getState().active.map((r) => r.hostId)).toEqual(['h1'])
  })

  it('drops a row that disappeared while offline', async () => {
    useSessionsStore.setState({ active: [], activeHostId: null, settings: null, projects: [] })
    useTabsStore.setState({ activeProjectKey: null, byProject: {}, mru: [], pendingActiveSession: {} })
    installPiwrightMock()
    useSessionsStore.getState().applyStatus(status('gone'))
    const api = window.piwright as unknown as Record<string, unknown>
    api['listSessions'] = vi.fn(() => Promise.resolve({ active: [] }))
    api['getSettings'] = vi.fn(() =>
      Promise.resolve({
        projects: [projA],
        projectTabs: {},
        lastProjectKey: keyA,
        kanbanEnabled: false,
        projectAdvanced: {},
        expandedProjects: {}
      } as unknown as Settings)
    )
    api['sessionHistory'] = vi.fn(() => Promise.resolve([]))
    await useSessionsStore.getState().load()
    expect(useSessionsStore.getState().active).toEqual([])
  })
})
