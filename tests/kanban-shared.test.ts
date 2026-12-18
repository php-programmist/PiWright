import { describe, expect, it } from 'vitest'
import {
  applyCardComment,
  applyCardCreate,
  applyCardDelete,
  applyCardMove,
  applyCardUpdate,
  applyColumnCreate,
  applyColumnCardsMove,
  applyColumnClear,
  applyColumnDelete,
  applyColumnMove,
  applyColumnRename,
  applyBoardRename,
  applyWorkflowDelete,
  applyWorkflowImport,
  applyWorkflowSet,
  attentionSessionOfCard,
  cardAttentionKey,
  casMutate,
  createDefaultBoard,
  isValidKanbanId,
  isValidKanbanImagePath,
  KANBAN_QA_ENTRIES_MAX,
  KanbanConflictError,
  mergeKanbanCardAttention,
  newKanbanId,
  parseKanbanBoard,
  parseWorkflowMarkdown,
  sanitizeKanbanName,
  serializeWorkflowMarkdown,
  applyCardQa,
  applyChecklistAdd,
  applyChecklistRemove,
  applyChecklistToggle,
  applyChecklistUpdate,
  KANBAN_CHECKLIST_MAX,
  type KanbanBoard,
  type KanbanBoardStore,
  type KanbanCard,
  type KanbanQaEntry,
} from '../src/shared/kanban'

const NOW = '2026-11-22T10:00:00.000Z'

function boardWithCards(): KanbanBoard {
  const board = createDefaultBoard('Test', 'b-11111111')
  board.columns = KANBAN_COLUMNS
  board.workflows = []
  board.cards = [
    card('c-00000001', 'col-00000001', 0),
    card('c-00000002', 'col-00000001', 1),
    card('c-00000003', 'col-00000002', 0),
    card('c-00000004', 'col-00000003', 0),
  ]
  return board
}

const KANBAN_COLUMNS = [
  { id: 'col-00000001', name: 'Backlog' },
  { id: 'col-00000002', name: 'Todo' },
  { id: 'col-00000003', name: 'In Progress' },
  { id: 'col-00000004', name: 'Review' },
  { id: 'col-00000005', name: 'Done' },
]

function card(id: string, columnId: string, order: number): KanbanBoard['cards'][number] {
  return {
    id,
    title: `Card ${id}`,
    description: '',
    columnId,
    order,
    createdAt: NOW,
    updatedAt: NOW,
    images: [],
    comments: [],
  }
}

function columnName(board: KanbanBoard, name: string): string {
  return board.columns.find((column) => column.name === name)!.id
}

function cardsIn(board: KanbanBoard, columnId: string): string[] {
  return board.cards
    .filter((item) => item.columnId === columnId)
    .sort((a, b) => a.order - b.order)
    .map((item) => item.id)
}

describe('kanban ids и sanitize', () => {
  it('newKanbanId даёт prefix + 8 hex', () => {
    for (const prefix of ['b', 'col', 'c', 'm', 'q', 'k'] as const) {
      const id = newKanbanId(prefix)
      expect(isValidKanbanId(id, prefix)).toBe(true)
    }
    expect(isValidKanbanId('c-12345', 'c')).toBe(false)
    expect(isValidKanbanId('c-12345678', 'col')).toBe(false)
    expect(isValidKanbanId('x-12345678', 'c')).toBe(false)
    expect(isValidKanbanId(42, 'c')).toBe(false)
  })

  it('sanitizeKanbanName: trim, пустое и длинное — null', () => {
    expect(sanitizeKanbanName('  My board  ')).toBe('My board')
    expect(sanitizeKanbanName('   ')).toBeNull()
    expect(sanitizeKanbanName('x'.repeat(201))).toBeNull()
    expect(sanitizeKanbanName(123)).toBeNull()
  })

  it('isValidKanbanImagePath отвергает абсолютные пути и ..', () => {
    expect(isValidKanbanImagePath('attachments/abc.png')).toBe(true)
    expect(isValidKanbanImagePath('../etc/passwd')).toBe(false)
    expect(isValidKanbanImagePath('/abs/path.png')).toBe(false)
    expect(isValidKanbanImagePath('C:\\tmp\\x.png')).toBe(false)
    expect(isValidKanbanImagePath('')).toBe(false)
  })
})

describe('createDefaultBoard и parseKanbanBoard', () => {
  it('дефолтная доска: 5 колонок, workflow, rev 0', () => {
    const board = createDefaultBoard()
    expect(board.version).toBe(1)
    expect(board.rev).toBe(0)
    expect(board.name).toBe('Default')
    expect(board.columns.map((column) => column.name)).toEqual(['Backlog', 'Todo', 'In Progress', 'Review', 'Done'])
    expect(board.workflows).toHaveLength(1)
    expect(board.workflows[0].columnId).toBe(board.columns.find((column) => column.name === 'Todo')!.id)
    expect(board.workflows[0].text).toContain('kanban_move to Review')
    expect(board.cards).toEqual([])
  })

  it('parseKanbanBoard принимает валидную доску', () => {
    const board = boardWithCards()
    expect(parseKanbanBoard(JSON.parse(JSON.stringify(board)))).toEqual(board)
  })

  it('parseKanbanBoard отбрасывает мусор', () => {
    expect(parseKanbanBoard(null)).toBeNull()
    expect(parseKanbanBoard({ version: 2 })).toBeNull()
    expect(parseKanbanBoard({ version: 1, id: 'b-11111111', rev: 0, columns: [] })).toBeNull()
    const board = boardWithCards()
    const broken = JSON.parse(JSON.stringify(board)) as Record<string, unknown>
    ;(broken['cards'] as Record<string, unknown>[]).push({ id: 'c-99999999', title: 'Orphan', columnId: 'col-nope', order: 0 })
    const parsed = parseKanbanBoard(broken)!
    expect(parsed.cards.map((item) => item.id)).not.toContain('c-99999999')
    expect(parsed.cards).toHaveLength(4)
  })

  it('parseKanbanBoard: старый формат workflow → один воркфлоу на Todo', () => {
    const legacy = { ...JSON.parse(JSON.stringify(boardWithCards())), workflow: 'Legacy steps', workflows: undefined }
    const parsed = parseKanbanBoard(legacy)!
    expect(parsed.workflows).toEqual([{ columnId: 'col-00000002', text: 'Legacy steps' }])
    const empty = parseKanbanBoard({ ...legacy, workflow: '' })!
    expect(empty.workflows).toEqual([])
  })

  it('parseKanbanBoard: workflows — дедуп по колонке, битые записи и чужие колонки отбрасываются', () => {
    const raw = {
      ...JSON.parse(JSON.stringify(boardWithCards())),
      workflows: [
        { columnId: 'col-00000002', text: 'Todo flow' },
        { columnId: 'col-00000002', text: 'Duplicate' },
        { columnId: 'col-nope', text: 'Ghost' },
        { columnId: 'col-00000004', text: '   ' },
        { columnId: 'col-00000004', text: 'Review flow' },
        'garbage',
      ],
      workflow: undefined,
    }
    const parsed = parseKanbanBoard(raw)!
    expect(parsed.workflows).toEqual([
      { columnId: 'col-00000002', text: 'Todo flow' },
      { columnId: 'col-00000004', text: 'Review flow' },
    ])
  })
})

describe('чистые мутации', () => {
  it('card create: в Backlog по умолчанию, в конец', () => {
    const board = applyCardCreate(boardWithCards(), { title: '  New  ', now: NOW })
    const backlog = columnName(board, 'Backlog')
    const ids = cardsIn(board, backlog)
    expect(ids).toHaveLength(3)
    expect(board.cards.find((item) => item.id === ids[2])!.title).toBe('New')
    expect(board.cards.find((item) => item.id === ids[2])!.order).toBe(2)
  })

  it('card create: пустой заголовок — throw', () => {
    expect(() => applyCardCreate(boardWithCards(), { title: '   ' })).toThrow('Invalid card title')
  })

  it('card update: title и description, updatedAt меняется', () => {
    const board = applyCardUpdate(boardWithCards(), { id: 'c-00000001', title: 'Renamed', description: 'Desc' })
    const updated = board.cards.find((item) => item.id === 'c-00000001')!
    expect(updated.title).toBe('Renamed')
    expect(updated.description).toBe('Desc')
    expect(updated.updatedAt).not.toBe(NOW)
  })

  it('card update: несуществующая карточка — throw', () => {
    expect(() => applyCardUpdate(boardWithCards(), { id: 'c-99999999', title: 'X' })).toThrow('Card not found')
  })

  it('card update: images — замена, фильтрация невалидных, undefined не трогает', () => {
    const withImages = applyCardUpdate(boardWithCards(), {
      id: 'c-00000001',
      images: ['attachments/a.png', '../evil.png', 'attachments/b.jpg', '/abs.png', ''],
    })
    expect(withImages.cards.find((item) => item.id === 'c-00000001')!.images).toEqual(['attachments/a.png', 'attachments/b.jpg'])

    const untouched = applyCardUpdate(boardWithCards(), { id: 'c-00000001', title: 'X' })
    expect(untouched.cards.find((item) => item.id === 'c-00000001')!.images).toEqual([])
  })

  it('card delete убирает карточку', () => {
    const board = applyCardDelete(boardWithCards(), 'c-00000001')
    expect(board.cards.map((item) => item.id)).not.toContain('c-00000001')
  })

  it('card move между колонками с переиндексацией обеих колонок', () => {
    const board = applyCardMove(boardWithCards(), { id: 'c-00000001', columnId: 'col-00000003', index: 0, now: NOW })
    const inProgress = columnName(board, 'In Progress')
    expect(cardsIn(board, inProgress)).toEqual(['c-00000001', 'c-00000004'])
    const backlog = columnName(board, 'Backlog')
    expect(cardsIn(board, backlog)).toEqual(['c-00000002'])
    expect(board.cards.find((item) => item.id === 'c-00000002')!.order).toBe(0)
    expect(board.cards.find((item) => item.id === 'c-00000001')!.order).toBe(0)
    expect(board.cards.find((item) => item.id === 'c-00000004')!.order).toBe(1)
  })

  it('card move внутри колонки переставляет', () => {
    const board = applyCardMove(boardWithCards(), { id: 'c-00000002', columnId: 'col-00000001', index: 0, now: NOW })
    const backlog = columnName(board, 'Backlog')
    expect(cardsIn(board, backlog)).toEqual(['c-00000002', 'c-00000001'])
  })

  it('card comment добавляет комментарий', () => {
    const comment = { id: 'm-00000001', author: 'user' as const, text: 'Hi', images: [], at: NOW }
    const board = applyCardComment(boardWithCards(), { id: 'c-00000001', comment })
    expect(board.cards.find((item) => item.id === 'c-00000001')!.comments).toEqual([comment])
  })

  it('card comment копирует session/commits комментария на карточку без дублей', () => {
    const first = {
      id: 'm-00000001',
      author: 'agent' as const,
      text: 'Done',
      images: [],
      at: NOW,
      session: { id: 's-1', title: 'Fix ux' },
      commits: [{ hash: 'a1b2c3d', message: 'fix' }],
    }
    let board = applyCardComment(boardWithCards(), { id: 'c-00000001', comment: first })
    let card = board.cards.find((item) => item.id === 'c-00000001')!
    expect(card.sessions).toEqual([{ id: 's-1', title: 'Fix ux', at: NOW }])
    expect(card.commits).toEqual([{ hash: 'a1b2c3d', message: 'fix', at: NOW }])
    const second = {
      id: 'm-00000002',
      author: 'agent' as const,
      text: 'More',
      images: [],
      at: '2026-11-22T11:00:00.000Z',
      session: { id: 's-1', title: 'Fix ux' },
      commits: [
        { hash: 'a1b2c3d', message: 'fix' },
        { hash: 'e4f5a6b', message: 'feat' },
      ],
    }
    board = applyCardComment(board, { id: 'c-00000001', comment: second })
    card = board.cards.find((item) => item.id === 'c-00000001')!
    expect(card.sessions).toEqual([{ id: 's-1', title: 'Fix ux', at: NOW }])
    expect(card.commits).toEqual([
      { hash: 'a1b2c3d', message: 'fix', at: NOW },
      { hash: 'e4f5a6b', message: 'feat', at: '2026-11-22T11:00:00.000Z' },
    ])
  })

  it('parseKanbanBoard читает sessions/commits карточки и отбрасывает битые записи', () => {
    const comment = {
      id: 'm-00000001',
      author: 'agent' as const,
      text: 'Done',
      images: [],
      at: NOW,
      session: { id: 's-1', title: 'Fix ux' },
    }
    let board = applyCardComment(boardWithCards(), { id: 'c-00000001', comment })
    board = {
      ...board,
      cards: board.cards.map((item) =>
        item.id === 'c-00000001'
          ? { ...item, commits: [{ hash: 'a1b2c3d', message: 'fix', at: NOW }, { hash: 'bad', message: 'x', at: 'nope' } as never] }
          : item,
      ),
    }
    const parsed = parseKanbanBoard(JSON.parse(JSON.stringify(board)))!
    const card = parsed.cards.find((item) => item.id === 'c-00000001')!
    expect(card.sessions).toEqual([{ id: 's-1', title: 'Fix ux', at: NOW }])
    expect(card.commits).toEqual([{ hash: 'a1b2c3d', message: 'fix', at: NOW }])
  })

  it('column create/rename/move', () => {
    let board = applyColumnCreate(boardWithCards(), 'Extra')
    expect(board.columns).toHaveLength(6)
    const extraId = board.columns[5].id
    board = applyColumnMove(board, { id: extraId, index: 1 })
    expect(board.columns[1].name).toBe('Extra')
    board = applyColumnRename(board, { id: extraId, name: 'Renamed' })
    expect(board.columns[1].name).toBe('Renamed')
  })

  it('column delete: карточки в Backlog, последнюю колонку удалить нельзя', () => {
    const board = applyColumnDelete(boardWithCards(), 'col-00000003')
    expect(board.columns.map((column) => column.name)).not.toContain('In Progress')
    const backlog = columnName(board, 'Backlog')
    expect(cardsIn(board, backlog)).toEqual(['c-00000001', 'c-00000002', 'c-00000004'])
    expect(() => applyColumnDelete({ ...board, columns: board.columns.slice(0, 1) }, board.columns[0].id)).toThrow('Cannot delete the last column')
  })

  it('column clear: удаляет карточки колонки, остальные не трогает', () => {
    const board = applyColumnClear(boardWithCards(), 'col-00000001')
    expect(cardsIn(board, 'col-00000001')).toEqual([])
    expect(cardsIn(board, 'col-00000002')).toEqual(['c-00000003'])
    expect(board.columns.map((column) => column.name)).toContain('Backlog')
    expect(() => applyColumnClear(boardWithCards(), 'col-nope')).toThrow('Column not found')
  })

  it('column cards move: все карточки в конец целевой, порядок сохранён', () => {
    const board = applyColumnCardsMove(boardWithCards(), { id: 'col-00000001', targetColumnId: 'col-00000004', now: NOW })
    expect(cardsIn(board, 'col-00000001')).toEqual([])
    expect(cardsIn(board, 'col-00000004')).toEqual(['c-00000001', 'c-00000002'])
    const moved = board.cards.find((item) => item.id === 'c-00000001')!
    expect(moved.updatedAt).toBe(NOW)
    expect(() => applyColumnCardsMove(boardWithCards(), { id: 'col-00000001', targetColumnId: 'col-nope' })).toThrow('Column not found')
  })

  it('column cards move: в ту же колонку — доска без изменений', () => {
    const board = boardWithCards()
    expect(applyColumnCardsMove(board, { id: 'col-00000001', targetColumnId: 'col-00000001' })).toBe(board)
  })

  it('workflow set и board rename', () => {
    const todoId = columnName(boardWithCards(), 'Todo')
    let board = applyWorkflowSet(boardWithCards(), todoId, 'Custom workflow')
    expect(board.workflows.find((item) => item.columnId === todoId)!.text).toBe('Custom workflow')
    board = applyBoardRename(board, 'Sprint')
    expect(board.name).toBe('Sprint')
    expect(() => applyBoardRename(board, '  ')).toThrow('Invalid board name')
  })

  it('workflow set: новый колонке append, замена существующего на месте, пустой текст — throw', () => {
    const todoId = columnName(boardWithCards(), 'Todo')
    const reviewId = columnName(boardWithCards(), 'Review')
    let board = applyWorkflowSet(boardWithCards(), todoId, 'Todo flow')
    board = applyWorkflowSet(board, reviewId, 'Review steps')
    expect(board.workflows.map((item) => item.columnId)).toEqual([todoId, reviewId])
    board = applyWorkflowSet(board, todoId, 'Replaced')
    expect(board.workflows.map((item) => item.columnId)).toEqual([todoId, reviewId])
    expect(board.workflows[0].text).toBe('Replaced')
    expect(() => applyWorkflowSet(board, todoId, '   ')).toThrow('Invalid workflow text')
    expect(() => applyWorkflowSet(board, 'col-nope', 'X')).toThrow('Column not found')
  })

  it('workflow delete убирает только свою колонку', () => {
    const todoId = columnName(boardWithCards(), 'Todo')
    const board = applyWorkflowDelete(boardWithCards(), todoId)
    expect(board.workflows).toEqual([])
  })
})

function threeColumnBoard(): KanbanBoard {
  return {
    version: 1,
    id: 'b-11111111',
    name: 'Test',
    rev: 0,
    workflows: [],
    columns: [
      { id: 'col-00000001', name: 'Backlog' },
      { id: 'col-00000002', name: 'Todo' },
      { id: 'col-00000003', name: 'QA' },
    ],
    cards: [],
  }
}

describe('workflow markdown', () => {
  it('serialize → parse round trip: пустой воркфлоу, экранирование # и ## строк', () => {
    let board = applyWorkflowSet(boardWithCards(), columnName(boardWithCards(), 'Todo'), '# hidden\n\\# already\n## kept\n#nospace\nplain')
    board = applyWorkflowSet(board, columnName(board, 'Review'), 'Review steps')
    const markdown = serializeWorkflowMarkdown(board)
    expect(markdown.split('\n')).toContain('\\# hidden')
    expect(markdown.split('\n')).toContain('\\\\# already')
    expect(markdown.split('\n')).toContain('## kept')
    expect(markdown.split('\n')).toContain('#nospace')
    expect(markdown.endsWith('\n')).toBe(true)
    const parsed = parseWorkflowMarkdown(markdown)
    expect(parsed.map((section) => section.name)).toEqual(['Backlog', 'Todo', 'In Progress', 'Review', 'Done'])
    expect(parsed[0].text).toBe('')
    expect(parsed[1].text).toBe('# hidden\n\\# already\n## kept\n#nospace\nplain')
    expect(parsed[3].text).toBe('Review steps')
    expect(parseWorkflowMarkdown(serializeWorkflowMarkdown(board))).toEqual(parsed)
  })

  it('CRLF парсится так же, как LF', () => {
    const board = applyWorkflowSet(boardWithCards(), columnName(boardWithCards(), 'Todo'), 'line one\nline two')
    const markdown = serializeWorkflowMarkdown(board)
    const crlf = markdown.split('\n').join('\r\n')
    expect(parseWorkflowMarkdown(crlf)).toEqual(parseWorkflowMarkdown(markdown))
  })

  it('BOM в начале отбрасывается', () => {
    const sections = parseWorkflowMarkdown('\uFEFF# Todo\nflow')
    expect(sections).toEqual([{ name: 'Todo', text: 'flow' }])
  })

  it('импорт заменяет существующий воркфлоу, пустое тело удаляет', () => {
    let board = applyWorkflowSet(boardWithCards(), columnName(boardWithCards(), 'Todo'), 'Old flow')
    board = applyWorkflowImport(board, [{ name: 'Todo', text: 'New flow' }])
    expect(board.workflows).toEqual([{ columnId: columnName(board, 'Todo'), text: 'New flow' }])
    const removed = applyWorkflowImport(board, [{ name: 'Todo', text: '' }])
    expect(removed.workflows).toEqual([])
  })

  it('колонка доски, отсутствующая в файле, сохраняет workflow и индекс', () => {
    const board = applyWorkflowSet(boardWithCards(), columnName(boardWithCards(), 'In Progress'), 'Keep me')
    const next = applyWorkflowImport(board, [{ name: 'Todo', text: 'Fresh' }])
    expect(next.columns.map((column) => column.name)).toEqual(['Backlog', 'Todo', 'In Progress', 'Review', 'Done'])
    expect(next.workflows).toEqual([
      { columnId: columnName(next, 'In Progress'), text: 'Keep me' },
      { columnId: columnName(next, 'Todo'), text: 'Fresh' },
    ])
  })

  it('новая колонка встаёт после левого соседа из файла', () => {
    const next = applyWorkflowImport(threeColumnBoard(), [
      { name: 'Backlog', text: 'b' },
      { name: 'Review', text: 'r' },
      { name: 'QA', text: 'q' },
    ])
    expect(next.columns.map((column) => column.name)).toEqual(['Backlog', 'Review', 'Todo', 'QA'])
    expect(next.workflows.find((item) => item.columnId === columnName(next, 'Review'))?.text).toBe('r')
    expect(next.workflows.find((item) => item.columnId === columnName(next, 'Backlog'))?.text).toBe('b')
    expect(next.workflows.find((item) => item.columnId === columnName(next, 'QA'))?.text).toBe('q')
    expect(next.workflows.find((item) => item.columnId === columnName(next, 'Todo'))).toBeUndefined()
  })

  it('новая первая колонка файла встаёт в индекс 0', () => {
    const next = applyWorkflowImport(threeColumnBoard(), [
      { name: 'Icebox', text: 'i' },
      { name: 'Backlog', text: 'b' },
    ])
    expect(next.columns.map((column) => column.name)).toEqual(['Icebox', 'Backlog', 'Todo', 'QA'])
    expect(next.workflows.find((item) => item.columnId === columnName(next, 'Icebox'))?.text).toBe('i')
  })

  it('несколько новых колонок подряд сохраняют порядок файла', () => {
    const next = applyWorkflowImport(threeColumnBoard(), [
      { name: 'Backlog', text: 'b' },
      { name: 'Icebox', text: 'i' },
      { name: 'Cold', text: 'c' },
    ])
    expect(next.columns.map((column) => column.name)).toEqual(['Backlog', 'Icebox', 'Cold', 'Todo', 'QA'])
    expect(next.workflows.find((item) => item.columnId === columnName(next, 'Icebox'))?.text).toBe('i')
    expect(next.workflows.find((item) => item.columnId === columnName(next, 'Cold'))?.text).toBe('c')
  })

  it('существующие колонки не переставляются, даже если файл перечисляет их иначе', () => {
    const next = applyWorkflowImport(threeColumnBoard(), [
      { name: 'QA', text: 'q' },
      { name: 'Backlog', text: 'b' },
      { name: 'Todo', text: 't' },
    ])
    expect(next.columns.map((column) => column.name)).toEqual(['Backlog', 'Todo', 'QA'])
  })

  it('parse бросает на битом файле', () => {
    expect(() => parseWorkflowMarkdown('\n\n')).toThrow('No column headings')
    expect(() => parseWorkflowMarkdown('# Todo\na\n# Todo\nb\n')).toThrow('Duplicate workflow column')
    expect(() => parseWorkflowMarkdown(`# Todo
${'x'.repeat(20001)}
`)).toThrow('Workflow text is too long')
    expect(() => parseWorkflowMarkdown('garbage before heading\n# Todo\nflow\n')).toThrow('Unexpected text before the first column heading')
    expect(() => parseWorkflowMarkdown('# ' + 'x'.repeat(201) + '\n')).toThrow('Invalid workflow column name')
  })
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

class FakeStore implements KanbanBoardStore {
  disk = new Map<string, KanbanBoard>()
  failWrites = false

  async read(boardId: string): Promise<KanbanBoard | null> {
    await tick()
    const board = this.disk.get(boardId)
    return board ? (JSON.parse(JSON.stringify(board)) as KanbanBoard) : null
  }

  async write(board: KanbanBoard): Promise<void> {
    await tick()
    if (this.failWrites) throw new KanbanConflictError()
    const current = this.disk.get(board.id)
    if (!current || current.rev !== board.rev - 1) throw new KanbanConflictError()
    this.disk.set(board.id, JSON.parse(JSON.stringify(board)) as KanbanBoard)
  }
}

function storeWith(board: KanbanBoard): FakeStore {
  const store = new FakeStore()
  store.disk.set(board.id, board)
  return store
}

describe('CAS', () => {
  it('успешная мутация пишет rev+1', async () => {
    const store = storeWith(boardWithCards())
    const value = await casMutate(store, 'b-11111111', (board) => ({
      board: applyBoardRename(board, 'Renamed'),
      value: board.name,
    }))
    expect(value).toBe('Test')
    expect(store.disk.get('b-11111111')!.rev).toBe(1)
    expect(store.disk.get('b-11111111')!.name).toBe('Renamed')
  })

  it('mutate вернул ту же доску — записи нет', async () => {
    const store = storeWith(boardWithCards())
    const value = await casMutate(store, 'b-11111111', (board) => ({ board, value: 'noop' }))
    expect(value).toBe('noop')
    expect(store.disk.get('b-11111111')!.rev).toBe(0)
  })

  it('доски нет — throw', async () => {
    const store = new FakeStore()
    await expect(casMutate(store, 'b-11111111', () => null)).rejects.toThrow('Board not found')
  })

  it('гонка двух мутаций: обе применены, rev 2', async () => {
    const store = storeWith(boardWithCards())
    const [first, second] = await Promise.all([
      casMutate(store, 'b-11111111', (board) => ({ board: applyBoardRename(board, 'A'), value: 'A' })),
      casMutate(store, 'b-11111111', (board) => ({ board: applyBoardRename(board, 'B'), value: 'B' }))
    ])
    expect([first, second]).toEqual(['A', 'B'])
    expect(store.disk.get('b-11111111')!.rev).toBe(2)
  })

  it('конфликты исчерпаны — throw после 10 попыток', async () => {
    const store = storeWith(boardWithCards())
    store.failWrites = true
    await expect(
      casMutate(store, 'b-11111111', (board) => ({ board: applyBoardRename(board, 'X'), value: null })),
    ).rejects.toThrow('Kanban CAS failed after 10 attempts')
  })

  it('чужая ошибка не глотается', async () => {
    const store = storeWith(boardWithCards())
    store.write = async () => {
      await tick()
      throw new Error('disk full')
    }
    await expect(
      casMutate(store, 'b-11111111', (board) => ({ board: applyBoardRename(board, 'X'), value: null })),
    ).rejects.toThrow('disk full')
  })
})

function cardWithSessions(sessions: Array<{ id: string; at: string }>): KanbanCard {
  return {
    id: 'c-00000001',
    title: 'Task',
    description: '',
    columnId: 'c-col-1',
    order: 0,
    createdAt: NOW,
    updatedAt: NOW,
    images: [],
    comments: [],
    sessions: sessions.map((s) => ({ id: s.id, title: s.id, at: s.at })),
  }
}

describe('kanbanCardAttention', () => {
  const attention = { sessions: ['s-old', 's-new'], dismissed: [] }

  it('берёт самую свежую непрочитанную сессию карточки', () => {
    const card = cardWithSessions([
      { id: 's-old', at: '2026-11-20T10:00:00.000Z' },
      { id: 's-new', at: '2026-11-22T10:00:00.000Z' },
    ])
    expect(attentionSessionOfCard(card, 'b-11111111', attention)?.id).toBe('s-new')
  })

  it('открытая карточка точку снимает', () => {
    const card = cardWithSessions([{ id: 's-new', at: NOW }])
    const dismissed = { sessions: attention.sessions, dismissed: [cardAttentionKey('b-11111111', card.id)] }
    expect(attentionSessionOfCard(card, 'b-11111111', dismissed)).toBeNull()
  })

  it('сессии карточки не в внимании — точки нет', () => {
    expect(attentionSessionOfCard(cardWithSessions([{ id: 's-other', at: NOW }]), 'b-11111111', attention)).toBeNull()
  })

  it('санитайзер: дедуп строк, пустые записи и мусор выкидываются', () => {
    const merged = mergeKanbanCardAttention({
      'p\u00001': { sessions: ['a', 'a', '', 1 as never], dismissed: 'no' },
      '': { sessions: ['a'], dismissed: [] },
      'p\u00002': { sessions: [], dismissed: [] },
      broken: null,
    })
    expect(merged).toEqual({ 'p\u00001': { sessions: ['a'], dismissed: [] } })
  })
})

describe('applyCardQa и parse qa', () => {
  const entry = (id: string): KanbanQaEntry => ({ id, question: `q-${id}`, answer: `a-${id}`, at: NOW })

  it('дописывает пары в конец card.qa, updatedAt обновляется', () => {
    const board = boardWithCards()
    const next = applyCardQa(board, { cardId: 'c-00000001', entries: [entry('q-11111111'), entry('q-22222222')], now: NOW })
    expect(next.cards[0].qa).toEqual([entry('q-11111111'), entry('q-22222222')])
    expect(next.cards[0].updatedAt).toBe(NOW)
    expect(next.cards[1].qa).toBeUndefined()
  })

  it('аппенд ко существующим и вытеснение старых за лимитом', () => {
    const board = boardWithCards()
    const first = applyCardQa(board, { cardId: 'c-00000001', entries: [entry('q-11111111')] })
    const ids = Array.from({ length: KANBAN_QA_ENTRIES_MAX }, (_, i) => `q-${String(i).padStart(8, '0')}`)
    const second = applyCardQa(first, { cardId: 'c-00000001', entries: ids.map(entry) })
    expect(second.cards[0].qa).toHaveLength(KANBAN_QA_ENTRIES_MAX)
    expect(second.cards[0].qa![0].id).toBe('q-00000000')
    expect(second.cards[0].qa!.at(-1)!.id).toBe(ids.at(-1))
  })

  it('пустой список — доска не меняется, чужой cardId — throw', () => {
    const board = boardWithCards()
    expect(applyCardQa(board, { cardId: 'c-00000001', entries: [] })).toBe(board)
    expect(() => applyCardQa(board, { cardId: 'c-99999999', entries: [entry('q-11111111')] })).toThrow('Card not found')
  })

  it('parseKanbanBoard сохраняет валидные qa и выкидывает мусор', () => {
    const board = boardWithCards()
    const withQa = applyCardQa(board, { cardId: 'c-00000001', entries: [entry('q-11111111')] })
    const parsed = parseKanbanBoard(JSON.parse(JSON.stringify({ ...withQa, cards: withQa.cards.map((c) => ({ ...c, qa: c.qa && [...c.qa, { id: 'bad', question: 'x', answer: 'y', at: NOW }] })) })))!
    expect(parsed!.cards[0].qa).toEqual([entry('q-11111111')])
  })
})

describe('чеклист карточки', () => {
  it('add дописывает пункты в конец с done:false и валидирует текст', () => {
    const board = boardWithCards()
    const next = applyChecklistAdd(board, { cardId: 'c-00000001', texts: ['  Сборка зелёная  ', 'Тесты прошли'] })
    const checklist = next.cards[0].checklist!
    expect(checklist).toHaveLength(2)
    expect(checklist[0].text).toBe('Сборка зелёная')
    expect(checklist[0].done).toBe(false)
    expect(checklist.every((item) => isValidKanbanId(item.id, 'k'))).toBe(true)
    expect(() => applyChecklistAdd(board, { cardId: 'c-00000001', texts: ['   '] })).toThrow('Invalid checklist item text')
    expect(() => applyChecklistAdd(board, { cardId: 'c-99999999', texts: ['x'] })).toThrow('Card not found')
  })

  it('add сверх лимита — ошибка, лимит учитывает существующие пункты', () => {
    const board = boardWithCards()
    const full = applyChecklistAdd(board, {
      cardId: 'c-00000001',
      texts: Array.from({ length: KANBAN_CHECKLIST_MAX }, (_, i) => `item ${i}`),
    })
    expect(() => applyChecklistAdd(full, { cardId: 'c-00000001', texts: ['one more'] })).toThrow('Checklist is full')
  })

  it('update меняет текст, чужой/битый id — throw', () => {
    const board = applyChecklistAdd(boardWithCards(), { cardId: 'c-00000001', texts: ['old'] })
    const itemId = board.cards[0].checklist![0].id
    const next = applyChecklistUpdate(board, { cardId: 'c-00000001', itemId, text: 'new text' })
    expect(next.cards[0].checklist![0].text).toBe('new text')
    expect(next.cards[0].checklist![0].done).toBe(false)
    expect(() => applyChecklistUpdate(board, { cardId: 'c-00000001', itemId: 'k-00000000', text: 'x' })).toThrow('Checklist item not found')
    expect(() => applyChecklistUpdate(board, { cardId: 'c-00000001', itemId: 'bad', text: 'x' })).toThrow('Invalid checklist item id')
  })

  it('remove удаляет пункт, последний — чеклист пустеет', () => {
    let board = applyChecklistAdd(boardWithCards(), { cardId: 'c-00000001', texts: ['a', 'b'] })
    const [first, second] = board.cards[0].checklist!
    board = applyChecklistRemove(board, { cardId: 'c-00000001', itemId: first.id })
    expect(board.cards[0].checklist!.map((item) => item.id)).toEqual([second.id])
    board = applyChecklistRemove(board, { cardId: 'c-00000001', itemId: second.id })
    expect(board.cards[0].checklist).toEqual([])
    expect(() => applyChecklistRemove(board, { cardId: 'c-00000001', itemId: first.id })).toThrow('Checklist item not found')
  })

  it('toggle меняет только done, текст не трогает', () => {
    const board = applyChecklistAdd(boardWithCards(), { cardId: 'c-00000001', texts: ['criterion'] })
    const itemId = board.cards[0].checklist![0].id
    const done = applyChecklistToggle(board, { cardId: 'c-00000001', itemId, done: true })
    expect(done.cards[0].checklist![0]).toMatchObject({ done: true, text: 'criterion' })
    const undone = applyChecklistToggle(done, { cardId: 'c-00000001', itemId, done: false })
    expect(undone.cards[0].checklist![0].done).toBe(false)
    expect(() => applyChecklistToggle(board, { cardId: 'c-00000001', itemId: 'k-00000000', done: true })).toThrow('Checklist item not found')
  })

  it('parseKanbanBoard сохраняет чеклист и выкидывает мусорные пункты', () => {
    const board = applyChecklistAdd(boardWithCards(), { cardId: 'c-00000001', texts: ['keep'] })
    const itemId = board.cards[0].checklist![0].id
    const toggled = applyChecklistToggle(board, { cardId: 'c-00000001', itemId, done: true })
    const raw = { ...toggled, cards: toggled.cards.map((c) => ({ ...c, checklist: c.checklist && [...c.checklist, { id: 'bad', text: 'x', done: false }] })) }
    const parsed = parseKanbanBoard(JSON.parse(JSON.stringify(raw)))!
    expect(parsed.cards[0].checklist).toEqual([{ id: itemId, text: 'keep', done: true }])
  })
})
