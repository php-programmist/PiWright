import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import type { KanbanBoard } from '../shared/kanban'
import type { ProjectEntry } from '../shared/ipc-contracts'

const project: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj-a' }

const board: KanbanBoard = {
  version: 1,
  id: 'b-11111111',
  name: 'PWR-kanban',
  rev: 1,
  workflows: [],
  columns: [{ id: 'col-11111111', name: 'Todo' }],
  cards: [
    {
      id: 'c-6f7b1d0b',
      title: 'Card',
      description: '',
      columnId: 'col-11111111',
      order: 0,
      createdAt: '2026-12-27T00:00:00.000Z',
      updatedAt: '2026-12-27T00:00:00.000Z',
      images: [],
      comments: [],
    },
  ],
}

async function render(extra: { onOpenInTab?: () => void }): Promise<string> {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('window', { __piwrightWeb: false, location: { hostname: 'localhost' } })
  const { CardPanel } = await import('../renderer/src/views/kanban/CardPanel')
  return renderToStaticMarkup(
    createElement(CardPanel, {
      project,
      board,
      cardId: 'c-6f7b1d0b',
      apply: () => {},
      onError: () => {},
      onRequestClose: () => {},
      onDeleted: () => {},
      ...extra,
    }),
  )
}

describe('CardPanel header', () => {
  it('run button sits left of the expand button', async () => {
    const html = await render({ onOpenInTab: () => {} })
    const run = html.indexOf('board-head-run')
    const expand = html.indexOf('board-head-expand')
    expect(run).toBeGreaterThan(-1)
    expect(expand).toBeGreaterThan(run)
  })

  it('run button stays without the expand button (task tab, phone)', async () => {
    const html = await render({})
    expect(html).toContain('board-head-run')
    expect(html).not.toContain('board-head-expand')
  })
})
