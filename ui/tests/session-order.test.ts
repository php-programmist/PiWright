import { describe, expect, it } from 'vitest'
import { useTabsStore } from '../renderer/src/stores/tabs'
import { useSessionsStore, type SessionRow } from '../renderer/src/stores/sessions'
import type { PiStatus, ProjectEntry } from '../shared/ipc-contracts'
import { installPiwrightMock } from './helpers/piwright-mock'

const projA: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj-a' }

function seed(active: SessionRow[]) {
  useSessionsStore.setState({ active, activeHostId: null, settings: null, projects: [] })
  useTabsStore.setState({ activeProjectKey: null, byProject: {}, mru: [], pendingActiveSession: {}, restoreFiles: {} })
}

function row(hostId: string): SessionRow {
  return { hostId, project: projA, title: 't', dot: 'idle', state: 'ready', sessionId: null, sessionFile: null, telegram: false, shared: false }
}

function status(hostId: string): PiStatus {
  return {
    hostId,
    state: 'ready',
    backend: 'native',
    model: null,
    sessionId: null,
    sessionFile: null,
    error: null,
    models: [],
    thinkingLevels: [],
    thinkingLevel: null,
    project: projA,
    title: 't',
    dot: 'idle'
  }
}

describe('session row order', () => {
  it('keeps the row position when a status update arrives for an existing session', () => {
    seed([row('h1'), row('h2'), row('h3')])
    installPiwrightMock()
    useSessionsStore.getState().applyStatus(status('h2'))
    expect(useSessionsStore.getState().active.map((r) => r.hostId)).toEqual(['h1', 'h2', 'h3'])
  })

  it('appends a new session row at the end', () => {
    seed([row('h1'), row('h2')])
    installPiwrightMock()
    useSessionsStore.getState().applyStatus(status('h3'))
    expect(useSessionsStore.getState().active.map((r) => r.hostId)).toEqual(['h1', 'h2', 'h3'])
  })
})
