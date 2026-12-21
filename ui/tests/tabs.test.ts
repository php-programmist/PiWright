import { describe, expect, it } from 'vitest'
import { MRU_LIMIT, useTabsStore } from '../renderer/src/stores/tabs'
import { useSessionsStore } from '../renderer/src/stores/sessions'
import type { ProjectEntry } from '../shared/ipc-contracts'
import { installPiwrightMock } from './helpers/piwright-mock'

const projA: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj-a' }
const keyA = 'native\u0000D:/tmp/proj-a'

function seed() {
  useSessionsStore.setState({ active: [], activeHostId: null, settings: null, projects: [] })
  useTabsStore.setState({ activeProjectKey: null, byProject: {}, mru: [] })
}

describe('tabs store MRU', () => {
  it('touchTab deduplicates and caps at MRU_LIMIT', () => {
    seed()
    for (let i = 0; i < 12; i++) useTabsStore.getState().touchTab(projA, `file\u0000f${i}`)
    let mru = useTabsStore.getState().mru
    expect(mru).toHaveLength(MRU_LIMIT)
    expect(mru[0]).toEqual({ kind: 'tab', key: keyA, id: 'file\u0000f11' })
    useTabsStore.getState().touchTab(projA, 'file\u0000f11')
    mru = useTabsStore.getState().mru
    expect(mru).toHaveLength(MRU_LIMIT)
    expect(mru[0]).toEqual({ kind: 'tab', key: keyA, id: 'file\u0000f11' })
  })
})

describe('tabs store open/close', () => {
  it('openTab adds and activates a tab, duplicates do not stack', () => {
    seed()
    useTabsStore.getState().openTab(projA, { kind: 'file', path: 'x.ts' })
    useTabsStore.getState().openTab(projA, { kind: 'file', path: 'x.ts' })
    expect(useTabsStore.getState().activeProjectKey).toBe(keyA)
    const entry = useTabsStore.getState().byProject[keyA]
    expect(entry.tabs).toHaveLength(1)
    expect(entry.activeId).toBe('file\u0000x.ts')
  })

  it('closeTab of the active tab falls back to the previous MRU tab', () => {
    seed()
    useTabsStore.setState({
      activeProjectKey: keyA,
      byProject: {
        [keyA]: {
          tabs: [
            { kind: 'file', project: projA, path: 'a.ts' },
            { kind: 'file', project: projA, path: 'b.ts' },
            { kind: 'file', project: projA, path: 'c.ts' }
          ],
          activeId: 'file\u0000c.ts'
        }
      },
      mru: [
        { kind: 'tab', key: keyA, id: 'file\u0000c.ts' },
        { kind: 'tab', key: keyA, id: 'file\u0000a.ts' }
      ]
    })
    useTabsStore.getState().closeTab(projA, 'file\u0000c.ts')
    const entry = useTabsStore.getState().byProject[keyA]
    expect(entry.activeId).toBe('file\u0000a.ts')
    expect(entry.tabs.map((t) => t.path)).toEqual(['a.ts', 'b.ts'])
  })

  it('closeTab without MRU falls back to the neighbour at the slot', () => {
    seed()
    useTabsStore.setState({
      activeProjectKey: keyA,
      byProject: {
        [keyA]: {
          tabs: [
            { kind: 'file', project: projA, path: 'a.ts' },
            { kind: 'file', project: projA, path: 'b.ts' }
          ],
          activeId: 'file\u0000a.ts'
        }
      }
    })
    useTabsStore.getState().closeTab(projA, 'file\u0000a.ts')
    const entry = useTabsStore.getState().byProject[keyA]
    expect(entry.activeId).toBe('file\u0000b.ts')
  })
})

describe('tabs store setActiveProject', () => {
  it('unknown key → empty entry, activates project sessions', () => {
    seed()
    const mock = installPiwrightMock()
    useTabsStore.getState().setActiveProject(keyA)
    expect(useTabsStore.getState().activeProjectKey).toBe(keyA)
    expect(useTabsStore.getState().byProject[keyA]).toEqual({ tabs: [], activeId: null })
    expect(mock.activateProjectSessions).toHaveBeenCalledWith(keyA)
  })
})