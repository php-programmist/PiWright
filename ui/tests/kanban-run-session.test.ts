import { describe, expect, it, vi } from 'vitest'
import { startCardSession } from '../renderer/src/lib/kanban-loop'
import { draftMap } from '../renderer/src/stores/chat'
import { useSessionsStore } from '../renderer/src/stores/sessions'
import { useTabsStore } from '../renderer/src/stores/tabs'
import { tFor } from '../renderer/src/lib/i18n'
import type { KanbanBoard, KanbanCard } from '../shared/kanban'
import type { ProjectEntry } from '../shared/ipc-contracts'
import { installPiwrightMock } from './helpers/piwright-mock'

const project: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj-a' }
const t = tFor('en')

function card(): KanbanCard {
  return {
    id: 'c-6f7b1d0b',
    title: 'Card',
    description: '',
    columnId: 'col-11111111',
    order: 0,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
    images: [],
    comments: [],
  }
}

function board(name: string): KanbanBoard {
  return { version: 1, id: 'b-11111111', name, rev: 1, workflows: [], columns: [], cards: [] }
}

function setup(boardCount: number): void {
  const mock = installPiwrightMock()
  mock.api.newSession = vi.fn(async () => ({ hostId: 'h-new' }))
  mock.api.kanbanBoards = vi.fn(async () => ({
    ok: true,
    error: null,
    boards: Array.from({ length: boardCount }, (_, i) => ({
      id: `b-${i}`,
      name: `Board ${i}`,
      rev: 1,
      columns: 0,
      cards: 0,
    })),
  }))
  useSessionsStore.setState({ active: [], activeHostId: null, settings: null, projects: [] })
  useTabsStore.setState({ activeProjectKey: null, byProject: {}, mru: [], pendingActiveSession: {}, restoreFiles: {} })
  draftMap.clear()
}

describe('startCardSession', () => {
  it('single board: prompt without board name', async () => {
    setup(1)
    await startCardSession(project, board('PWR-kanban'), card(), t)
    expect(draftMap.get('h-new')).toBe('Kanban. Take the task kanban:task:c-6f7b1d0b and complete it')
    expect(useSessionsStore.getState().activeHostId).toBe('h-new')
  })

  it('several boards: prompt names the board', async () => {
    setup(2)
    await startCardSession(project, board('PWR-kanban'), card(), t)
    expect(draftMap.get('h-new')).toBe(
      'Kanban. Take the task kanban:task:c-6f7b1d0b on the PWR-kanban board and complete it',
    )
  })
})
