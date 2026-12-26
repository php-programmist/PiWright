import { describe, expect, it } from 'vitest'
import { useTabsStore } from '../renderer/src/stores/tabs'
import { useSessionsStore, type SessionRow } from '../renderer/src/stores/sessions'
import type { PiStatus, ProjectEntry, Settings } from '../shared/ipc-contracts'
import { installPiwrightMock } from './helpers/piwright-mock'

const projA: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj-a' }
const keyA = 'native\u0000D:/tmp/proj-a'
const projB: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj-b' }
const keyB = 'native\u0000D:/tmp/proj-b'

function seedSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    projects: [projA],
    projectTabs: {},
    lastProjectKey: null,
    kanbanEnabled: false,
    projectAdvanced: {},
    ...overrides
  } as Settings
}

function seed(settings: Settings | null = null) {
  useSessionsStore.setState({ active: [], activeHostId: null, settings, projects: [] })
  useTabsStore.setState({ activeProjectKey: null, byProject: {}, mru: [], pendingActiveSession: {}, restoreFiles: {} })
}

function sessionRow(hostId: string, sessionFile: string | null, project: ProjectEntry = projA): SessionRow {
  return { hostId, project, title: 't', dot: 'idle', state: 'ready', sessionId: null, sessionFile, telegram: false, shared: false }
}

function status(hostId: string, sessionFile: string | null): PiStatus {
  return {
    hostId,
    state: 'ready',
    backend: 'native',
    model: null,
    sessionId: null,
    sessionFile,
    error: null,
    models: [],
    thinkingLevels: [],
    thinkingLevel: null,
    project: projA,
    title: 't',
    dot: 'idle'
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('session active restore', () => {
  it('persist writes activeSessionFile when the active session chat replaces the project tab', async () => {
    seed(seedSettings({ projectTabs: { [keyA]: { tabs: [{ kind: 'file', path: 'a.ts' }] } } }))
    const mock = installPiwrightMock()
    useSessionsStore.setState({ active: [sessionRow('h1', 's1.jsonl')], activeHostId: 'h1' })
    useTabsStore.setState({
      activeProjectKey: keyA,
      byProject: { [keyA]: { tabs: [{ kind: 'file', project: projA, path: 'a.ts' }], activeId: 'file\u0000a.ts' } }
    })
    useTabsStore.getState().activateSession(projA)
    await flush()
    const patch = mock.setSettings.mock.calls[0][0] as { projectTabs: Record<string, { tabs: unknown[]; activeIndex?: number; activeSessionFile?: string }> }
    expect(patch.projectTabs[keyA].activeSessionFile).toBe('s1.jsonl')
    expect(patch.projectTabs[keyA].activeIndex).toBeUndefined()
  })

  it('rememberActiveSession writes activeSessionFile for an unhydrated project', async () => {
    seed(seedSettings())
    const mock = installPiwrightMock()
    useSessionsStore.setState({ active: [sessionRow('h1', 's1.jsonl')] })
    useSessionsStore.getState().setActive('h1')
    await flush()
    const patch = mock.setSettings.mock.calls[0][0] as { projectTabs: Record<string, unknown> }
    expect(patch.projectTabs[keyA]).toEqual({ tabs: [], activeSessionFile: 's1.jsonl' })
  })

  it('setActiveProject restores the pending session and activates it when the row arrives', () => {
    seed(seedSettings({ projectTabs: { [keyA]: { tabs: [], activeSessionFile: 's1.jsonl' } }, lastProjectKey: keyA }))
    installPiwrightMock()
    useTabsStore.getState().setActiveProject(keyA)
    expect(useTabsStore.getState().pendingActiveSession[keyA]).toBe('s1.jsonl')
    expect(useSessionsStore.getState().activeHostId).toBe(null)
    useSessionsStore.getState().applyStatus(status('h1', 's1.jsonl'))
    expect(useSessionsStore.getState().activeHostId).toBe('h1')
    expect(useTabsStore.getState().pendingActiveSession[keyA]).toBeUndefined()
  })

  it('strict wait: a different session file does not activate while pending', () => {
    seed(seedSettings({ projectTabs: { [keyA]: { tabs: [], activeSessionFile: 's1.jsonl' } }, lastProjectKey: keyA }))
    installPiwrightMock()
    useTabsStore.getState().setActiveProject(keyA)
    useSessionsStore.getState().applyStatus(status('h1', 'other.jsonl'))
    expect(useSessionsStore.getState().activeHostId).toBe(null)
    expect(useTabsStore.getState().pendingActiveSession[keyA]).toBe('s1.jsonl')
  })

  it('no activeSessionFile falls back to the first session host', () => {
    seed(seedSettings({ projectTabs: { [keyA]: { tabs: [{ kind: 'file', path: 'a.ts' }] } } }))
    installPiwrightMock()
    useSessionsStore.setState({ active: [sessionRow('h1', 's1.jsonl')] })
    useTabsStore.getState().setActiveProject(keyA)
    expect(useSessionsStore.getState().activeHostId).toBe('h1')
  })

  it('forgetHost clears a pending entry matching the closed session file', () => {
    seed(seedSettings({ projectTabs: { [keyA]: { tabs: [], activeSessionFile: 's1.jsonl' } }, lastProjectKey: keyA }))
    installPiwrightMock()
    useSessionsStore.setState({ active: [sessionRow('h0', 's0.jsonl')], activeHostId: 'h0' })
    useTabsStore.getState().setActiveProject(keyA)
    useSessionsStore.getState().applyStatus(status('h1', 's1.jsonl'))
    expect(useTabsStore.getState().pendingActiveSession[keyA]).toBe('s1.jsonl')
    useSessionsStore.getState().forgetHost('h1')
    expect(useTabsStore.getState().pendingActiveSession[keyA]).toBeUndefined()
  })

  it('stale activeSessionFile falls back to the first restored session', async () => {
    seed(seedSettings({ projectTabs: { [keyA]: { tabs: [], activeSessionFile: 'gone.jsonl' } }, lastProjectKey: keyA }))
    const mock = installPiwrightMock()
    mock.activateProjectSessions.mockResolvedValue({ sessionFiles: ['s1.jsonl'] })
    useTabsStore.getState().setActiveProject(keyA)
    await flush()
    useSessionsStore.getState().applyStatus(status('h1', 's1.jsonl'))
    expect(useSessionsStore.getState().activeHostId).toBe('h1')
    expect(useTabsStore.getState().pendingActiveSession[keyA]).toBeUndefined()
  })
})

describe('project switch activates the project last active tab', () => {
  it('picks the last active session from MRU over the first session', () => {
    seed(seedSettings({ projects: [projA, projB] }))
    installPiwrightMock()
    useSessionsStore.setState({
      active: [sessionRow('a1', 'a1.jsonl'), sessionRow('b1', 'b1.jsonl', projB), sessionRow('b2', 'b2.jsonl', projB)],
      activeHostId: 'a1'
    })
    useTabsStore.setState({ mru: [{ kind: 'session', hostId: 'b2', key: keyB }] })
    useTabsStore.getState().setActiveProject(keyB)
    expect(useSessionsStore.getState().activeHostId).toBe('b2')
  })

  it('moves the active session to the target project while a project tab stays active', () => {
    seed(seedSettings({ projects: [projA, projB], projectTabs: { [keyB]: { tabs: [{ kind: 'file', path: 'b.ts' }], activeIndex: 0 } } }))
    installPiwrightMock()
    useSessionsStore.setState({ active: [sessionRow('a1', 'a1.jsonl'), sessionRow('b1', 'b1.jsonl', projB)], activeHostId: 'a1' })
    useTabsStore.getState().setActiveProject(keyB)
    expect(useTabsStore.getState().byProject[keyB].activeId).toBe('file\u0000b.ts')
    expect(useSessionsStore.getState().activeHostId).toBe('b1')
  })

  it('falls back to the saved activeSessionFile when MRU has no entry', () => {
    seed(seedSettings({ projects: [projA, projB], projectTabs: { [keyB]: { tabs: [], activeSessionFile: 'b2.jsonl' } } }))
    installPiwrightMock()
    useSessionsStore.setState({
      active: [sessionRow('b1', 'b1.jsonl', projB), sessionRow('b2', 'b2.jsonl', projB)],
      activeHostId: null
    })
    useTabsStore.getState().setActiveProject(keyB)
    expect(useSessionsStore.getState().activeHostId).toBe('b2')
  })

  it('clears the active session when the target project has no sessions', () => {
    seed(seedSettings({ projects: [projA, projB] }))
    installPiwrightMock()
    useSessionsStore.setState({ active: [sessionRow('a1', 'a1.jsonl')], activeHostId: 'a1' })
    useTabsStore.getState().setActiveProject(keyB)
    expect(useSessionsStore.getState().activeHostId).toBe(null)
  })
})