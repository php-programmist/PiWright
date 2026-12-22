import { describe, expect, it } from 'vitest'
import { applyBlocksAdd, applyBlocksRemove, applyCardCreate, createDefaultBoard, parseKanbanBoard } from '../shared/kanban'
import type { KanbanBoard } from '../shared/kanban'

function boardWithCards(count: number): { board: KanbanBoard; ids: string[] } {
  let board = createDefaultBoard()
  const ids: string[] = []
  for (let i = 0; i < count; i += 1) {
    board = applyCardCreate(board, { title: `Task ${i}` })
    ids.push(board.cards[board.cards.length - 1].id)
  }
  return { board, ids }
}

function blocksOf(board: KanbanBoard, cardId: string) {
  return board.cards.find((card) => card.id === cardId)!.blocks
}

describe('applyBlocksAdd', () => {
  it('adds an entry with a generated x- id', () => {
    const { board, ids } = boardWithCards(2)
    const next = applyBlocksAdd(board, { cardId: ids[0]!, entries: [{ cardId: ids[1]!, title: 'Task 1' }] })
    const blocks = blocksOf(next, ids[0]!)
    expect(blocks).toHaveLength(1)
    expect(blocks![0]!.id).toMatch(/^x-[0-9a-f]{8}$/)
    expect(blocks![0]!.cardId).toBe(ids[1])
    expect(blocks![0]!.title).toBe('Task 1')
    expect(blocks![0]!.boardId).toBeUndefined()
    expect(blocks![0]!.project).toBeUndefined()
    expect(Number.isNaN(Date.parse(blocks![0]!.at))).toBe(false)
  })

  it('keeps boardId and project when provided', () => {
    const { board, ids } = boardWithCards(1)
    const next = applyBlocksAdd(board, {
      cardId: ids[0]!,
      entries: [{ cardId: 'c-11111111', boardId: 'b-22222222', project: 'D:/other/repo', title: 'Foreign' }],
    })
    const block = blocksOf(next, ids[0]!)![0]!
    expect(block.boardId).toBe('b-22222222')
    expect(block.project).toBe('D:/other/repo')
  })

  it('skips duplicates by project|boardId|cardId', () => {
    const { board, ids } = boardWithCards(2)
    const entry = { cardId: ids[1]!, title: 'Task 1' }
    let next = applyBlocksAdd(board, { cardId: ids[0]!, entries: [entry] })
    next = applyBlocksAdd(next, { cardId: ids[0]!, entries: [entry] })
    next = applyBlocksAdd(next, { cardId: ids[0]!, entries: [entry, entry] })
    expect(blocksOf(next, ids[0]!)).toHaveLength(1)
  })

  it('throws on self-block', () => {
    const { board, ids } = boardWithCards(1)
    expect(() => applyBlocksAdd(board, { cardId: ids[0]!, entries: [{ cardId: ids[0]!, title: 'Task 0' }] })).toThrow(
      'A card cannot block itself',
    )
  })

  it('same card id on another board is not a self-block', () => {
    const { board, ids } = boardWithCards(1)
    const next = applyBlocksAdd(board, { cardId: ids[0]!, entries: [{ cardId: ids[0]!, boardId: 'b-22222222', title: 'Other board' }] })
    expect(blocksOf(next, ids[0]!)).toHaveLength(1)
  })

  it('throws when the list would exceed 50', () => {
    const { board, ids } = boardWithCards(52)
    const source = ids[0]!
    const first50 = ids.slice(1, 51).map((id) => ({ cardId: id, title: 'x' }))
    const next = applyBlocksAdd(board, { cardId: source, entries: first50 })
    expect(blocksOf(next, source)).toHaveLength(50)
    expect(() => applyBlocksAdd(next, { cardId: source, entries: [{ cardId: ids[51]!, title: 'x' }] })).toThrow(
      'Blocks list is full (max 50)',
    )
  })
})

describe('applyBlocksRemove', () => {
  it('removes an entry and clears the list to undefined', () => {
    const { board, ids } = boardWithCards(3)
    const source = ids[0]!
    let next = applyBlocksAdd(board, {
      cardId: source,
      entries: [
        { cardId: ids[1]!, title: 'Task 1' },
        { cardId: ids[2]!, title: 'Task 2' },
      ],
    })
    const first = blocksOf(next, source)![0]!
    next = applyBlocksRemove(next, { cardId: source, itemId: first.id })
    expect(blocksOf(next, source)).toHaveLength(1)
    expect(blocksOf(next, source)![0]!.cardId).toBe(ids[2])
    next = applyBlocksRemove(next, { cardId: source, itemId: blocksOf(next, source)![0]!.id })
    expect(blocksOf(next, source)).toBeUndefined()
  })

  it('rejects invalid item id and unknown item', () => {
    const { board, ids } = boardWithCards(2)
    const next = applyBlocksAdd(board, { cardId: ids[0]!, entries: [{ cardId: ids[1]!, title: 'Task 1' }] })
    expect(() => applyBlocksRemove(next, { cardId: ids[0]!, itemId: 'k-11111111' })).toThrow('Invalid block item id')
    expect(() => applyBlocksRemove(next, { cardId: ids[0]!, itemId: 'x-11111111' })).toThrow('Block not found')
  })
})

describe('parseKanbanBoard blocks', () => {
  it('drops malformed entries and keeps valid ones', () => {
    const { board, ids } = boardWithCards(3)
    const raw = JSON.parse(JSON.stringify(board))
    const now = new Date().toISOString()
    raw.cards[0].blocks = [
      { id: 'x-11111111', cardId: ids[1], title: 'Good', at: now },
      { id: 'k-11111111', cardId: ids[1], title: 'bad id prefix', at: now },
      { id: 'x-22222222', cardId: 'not-a-card', title: 'bad cardId', at: now },
      { id: 'x-33333333', cardId: ids[2], title: 42, at: now },
      { id: 'x-44444444', cardId: ids[2], title: 'bad boardId', boardId: 'b-zzzzzzzz', at: now },
      { id: 'x-55555555', cardId: ids[2], title: '   ', at: now },
      { id: 'x-66666666', cardId: ids[2], title: 'no at' },
      { id: 'x-77777777', cardId: ids[2], title: 'bad project', project: '', at: now },
      { id: 'x-88888888', cardId: ids[1], title: 'Foreign', boardId: 'b-11111111', project: 'D:/other/repo', at: now },
    ]
    const parsed = parseKanbanBoard(raw)!
    const blocks = parsed.cards[0]!.blocks!
    expect(blocks.map((item) => item.id)).toEqual(['x-11111111', 'x-88888888'])
    expect(blocks[1]!.boardId).toBe('b-11111111')
    expect(blocks[1]!.project).toBe('D:/other/repo')
  })

  it('card without blocks parses to undefined', () => {
    const { board } = boardWithCards(1)
    const parsed = parseKanbanBoard(JSON.parse(JSON.stringify(board)))!
    expect(parsed.cards[0]!.blocks).toBeUndefined()
  })
})
