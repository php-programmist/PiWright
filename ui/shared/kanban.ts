/** Канбан-доска: типы файла доски (spec/kanban-plan.md §1), чистые мутации, CAS-протокол.
 *  Используется main-процессом и renderer'ом; расширение pi дублирует компактную копию. */
import type { KanbanCardAttention } from './ipc-contracts'

export interface KanbanColumn {
  id: string
  name: string
}

export interface KanbanSessionRef {
  id: string
  title: string
}

export interface KanbanCommitRef {
  hash: string
  message: string
}

/** Сессия/коммит, скопированные с комментария на карточку; at — время комментария-источника. */
export interface KanbanCardSession extends KanbanSessionRef {
  at: string
}

export interface KanbanCardCommit extends KanbanCommitRef {
  at: string
}

/** Пара вопрос/ответ из ask_question-диалога сессии, привязанной к карточке. */
export interface KanbanQaEntry {
  id: string
  question: string
  answer: string
  at: string
}

/** Пункт чеклиста приёмки карточки; done отмечает только пользователь (UI), агент — нет. */
export interface KanbanChecklistItem {
  id: string
  text: string
  done: boolean
}

/** Target of "this card blocks…"; absent boardId = same board, absent project = same repo. */
export interface KanbanBlockRef {
  id: string
  cardId: string
  boardId?: string
  project?: string
  /** Snapshot of the target title at add time. */
  title: string
  at: string
}

export interface KanbanComment {
  id: string
  author: 'user' | 'agent'
  /** Роль агента-автора ('developer' по умолчанию, 'QA' и т.п.); у user-комментариев отсутствует. */
  role?: string
  text: string
  images: string[]
  at: string
  session?: KanbanSessionRef
  commits?: KanbanCommitRef[]
}

export interface KanbanCard {
  id: string
  title: string
  description: string
  columnId: string
  order: number
  createdAt: string
  updatedAt: string
  images: string[]
  comments: KanbanComment[]
  sessions?: KanbanCardSession[]
  commits?: KanbanCardCommit[]
  qa?: KanbanQaEntry[]
  checklist?: KanbanChecklistItem[]
  blocks?: KanbanBlockRef[]
  blockedBy?: KanbanBlockRef[]
}

/** Воркфлоу доски: максимум один на колонку, имя воркфлоу — имя колонки. */
export interface KanbanWorkflow {
  columnId: string
  text: string
}

export interface KanbanBoard {
  version: 1
  id: string
  name: string
  rev: number
  workflows: KanbanWorkflow[]
  columns: KanbanColumn[]
  cards: KanbanCard[]
}

export const KANBAN_DEFAULT_COLUMNS = ['Backlog', 'Todo', 'In Progress', 'Review', 'Done'] as const

export const KANBAN_DEFAULT_WORKFLOW = [
  '1. kanban_pick_task already renamed the session to the card title and added a session-link comment. Do not repeat those steps.',
  '2. If the card has Images, study them before coding — they arrive as image blocks in the kanban_pick_task/kanban_get_card result.',
  '3. Move the card to In Progress with kanban_move (kanban_pick_task does not move it).',
  '4. Implement the task.',
  '5. When done, call kanban_move to Review and add comment to the card:',
  '   a) pass commit hashes via the commits parameter of kanban_move/kanban_comment (hash + optional message); hashes written as plain text in the comment body do not become clickable badges;',
  '   b) a short completion report.',
  '   c) pass your role via the role parameter of kanban_move/kanban_comment (default "developer"; other agents pass their own role, e.g. "QA").',
  '6. Never move a card to Done yourself — the user does that after review.',
].join('\n')

const KANBAN_ID_HEX = '[0-9a-f]{8}'
const KANBAN_ID_SUFFIX_REGEX = new RegExp(`^${KANBAN_ID_HEX}$`)

export function isValidKanbanId(id: unknown, prefix: 'b' | 'col' | 'c' | 'm' | 'q' | 'k' | 'x'): id is string {
  return typeof id === 'string' && id.startsWith(`${prefix}-`) && KANBAN_ID_SUFFIX_REGEX.test(id.slice(prefix.length + 1))
}

export function newKanbanId(prefix: 'b' | 'col' | 'c' | 'm' | 'q' | 'k' | 'x'): string {
  const hex = crypto.randomUUID().replace(/-/g, '').slice(0, 8)
  return `${prefix}-${hex}`
}

const KANBAN_NAME_MAX = 200
const KANBAN_TITLE_MAX = 300
const KANBAN_DESCRIPTION_MAX = 10000
export const KANBAN_COMMENT_MAX = 10000
export const KANBAN_QA_MAX = 2000
export const KANBAN_QA_ENTRIES_MAX = 100
export const KANBAN_CHECKLIST_ITEM_MAX = 500
export const KANBAN_CHECKLIST_MAX = 50
export const KANBAN_BLOCKS_MAX = 50
const KANBAN_BLOCK_PROJECT_MAX = 500
export const KANBAN_ROLE_MAX = 32
const KANBAN_WORKFLOW_MAX = 20000

/** Строка после trim: непустая и не длиннее max; иначе null. */
export function sanitizeKanbanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > max) return null
  return trimmed
}

export function sanitizeKanbanName(value: unknown): string | null {
  return sanitizeKanbanText(value, KANBAN_NAME_MAX)
}

export function sanitizeKanbanTitle(value: unknown): string | null {
  return sanitizeKanbanText(value, KANBAN_TITLE_MAX)
}

/** Путь картинки внутри .piwright/kanban: относительный, без «..», не пустой. */
export function isValidKanbanImagePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) return false
  if (value.includes('\\') || value.startsWith('/')) return false
  return value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function isIsoString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value))
}

function sanitizeStringArray(value: unknown, isValid: (item: unknown) => boolean): string[] {
  if (!Array.isArray(value)) return []
  return value.filter(isValid)
}

function parseComment(raw: unknown): KanbanComment | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (!isValidKanbanId(record['id'], 'm')) return null
  const author = record['author']
  if (author !== 'user' && author !== 'agent') return null
  const text = record['text']
  if (typeof text !== 'string' || text.length > KANBAN_COMMENT_MAX) return null
  if (!isIsoString(record['at'])) return null
  const comment: KanbanComment = {
    id: record['id'],
    author,
    text,
    images: sanitizeStringArray(record['images'], isValidKanbanImagePath),
    at: record['at'],
  }
  const role = sanitizeKanbanText(record['role'], KANBAN_ROLE_MAX)
  if (role !== null) comment.role = role
  const session = record['session']
  if (session !== null && typeof session === 'object' && !Array.isArray(session)) {
    const sessionRecord = session as Record<string, unknown>
    if (typeof sessionRecord['id'] === 'string' && typeof sessionRecord['title'] === 'string') {
      comment.session = { id: sessionRecord['id'], title: sessionRecord['title'] }
    }
  }
  const commits = record['commits']
  if (Array.isArray(commits)) {
    const parsed: KanbanCommitRef[] = []
    for (const item of commits) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const commitRecord = item as Record<string, unknown>
      if (typeof commitRecord['hash'] !== 'string' || typeof commitRecord['message'] !== 'string') continue
      parsed.push({ hash: commitRecord['hash'], message: commitRecord['message'] })
    }
    if (parsed.length > 0) comment.commits = parsed
  }
  return comment
}

function parseCardSessions(raw: unknown): KanbanCardSession[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const parsed: KanbanCardSession[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (typeof record['id'] !== 'string' || typeof record['title'] !== 'string' || !isIsoString(record['at'])) continue
    parsed.push({ id: record['id'], title: record['title'], at: record['at'] })
  }
  return parsed.length > 0 ? parsed : undefined
}

function parseCardCommits(raw: unknown): KanbanCardCommit[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const parsed: KanbanCardCommit[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (typeof record['hash'] !== 'string' || typeof record['message'] !== 'string' || !isIsoString(record['at'])) continue
    parsed.push({ hash: record['hash'], message: record['message'], at: record['at'] })
  }
  return parsed.length > 0 ? parsed : undefined
}

function parseCardQa(raw: unknown): KanbanQaEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const parsed: KanbanQaEntry[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (!isValidKanbanId(record['id'], 'q')) continue
    const question = sanitizeKanbanText(record['question'], KANBAN_QA_MAX)
    const answer = sanitizeKanbanText(record['answer'], KANBAN_QA_MAX)
    if (question === null || answer === null || !isIsoString(record['at'])) continue
    parsed.push({ id: record['id'], question, answer, at: record['at'] })
  }
  return parsed.length > 0 ? parsed : undefined
}

function parseCardChecklist(raw: unknown): KanbanChecklistItem[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const parsed: KanbanChecklistItem[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (!isValidKanbanId(record['id'], 'k')) continue
    const text = sanitizeKanbanText(record['text'], KANBAN_CHECKLIST_ITEM_MAX)
    if (text === null || typeof record['done'] !== 'boolean') continue
    parsed.push({ id: record['id'], text, done: record['done'] })
  }
  return parsed.length > 0 ? parsed : undefined
}

function parseCardBlocks(raw: unknown): KanbanBlockRef[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const parsed: KanbanBlockRef[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (!isValidKanbanId(record['id'], 'x') || !isValidKanbanId(record['cardId'], 'c')) continue
    const boardId = record['boardId']
    if (boardId !== undefined && !isValidKanbanId(boardId, 'b')) continue
    const project = record['project']
    if (project !== undefined && (typeof project !== 'string' || project.length === 0 || project.length > KANBAN_BLOCK_PROJECT_MAX)) continue
    const title = sanitizeKanbanText(record['title'], KANBAN_TITLE_MAX)
    if (title === null || !isIsoString(record['at'])) continue
    parsed.push({
      id: record['id'],
      cardId: record['cardId'],
      ...(boardId !== undefined ? { boardId } : {}),
      ...(project !== undefined ? { project } : {}),
      title,
      at: record['at'],
    })
  }
  return parsed.length > 0 ? parsed : undefined
}

function parseCard(raw: unknown, columnIds: Set<string>): KanbanCard | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (!isValidKanbanId(record['id'], 'c')) return null
  const title = record['title']
  if (typeof title !== 'string' || title.length === 0 || title.length > KANBAN_TITLE_MAX) return null
  const columnId = record['columnId']
  if (typeof columnId !== 'string' || !columnIds.has(columnId)) return null
  const order = record['order']
  if (typeof order !== 'number' || !Number.isInteger(order)) return null
  if (!isIsoString(record['createdAt']) || !isIsoString(record['updatedAt'])) return null
  const description = record['description']
  const commentsRaw = record['comments']
  const comments: KanbanComment[] = []
  if (Array.isArray(commentsRaw)) {
    for (const item of commentsRaw) {
      const comment = parseComment(item)
      if (comment !== null) comments.push(comment)
    }
  }
  return {
    id: record['id'],
    title,
    description: typeof description === 'string' ? description.slice(0, KANBAN_DESCRIPTION_MAX) : '',
    columnId,
    order,
    createdAt: record['createdAt'],
    updatedAt: record['updatedAt'],
    images: sanitizeStringArray(record['images'], isValidKanbanImagePath),
    comments,
    sessions: parseCardSessions(record['sessions']),
    commits: parseCardCommits(record['commits']),
    qa: parseCardQa(record['qa']),
    checklist: parseCardChecklist(record['checklist']),
    blocks: parseCardBlocks(record['blocks']),
    blockedBy: parseCardBlocks(record['blockedBy']),
  }
}

/** Доска из прочитанного JSON: невалидные поля/записи отбрасываются, битая структура — null. */
export function parseKanbanBoard(raw: unknown): KanbanBoard | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record['version'] !== 1) return null
  if (!isValidKanbanId(record['id'], 'b')) return null
  const rev = record['rev']
  if (typeof rev !== 'number' || !Number.isInteger(rev) || rev < 0) return null
  const columnsRaw = record['columns']
  if (!Array.isArray(columnsRaw)) return null
  const columns: KanbanColumn[] = []
  const columnIds = new Set<string>()
  for (const item of columnsRaw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const columnRecord = item as Record<string, unknown>
    if (!isValidKanbanId(columnRecord['id'], 'col') || columnIds.has(columnRecord['id'])) continue
    const name = sanitizeKanbanName(columnRecord['name'])
    if (name === null) continue
    columnIds.add(columnRecord['id'])
    columns.push({ id: columnRecord['id'], name })
  }
  if (columns.length === 0) return null
  const cardsRaw = record['cards']
  const cards: KanbanCard[] = []
  if (Array.isArray(cardsRaw)) {
    for (const item of cardsRaw) {
      const card = parseCard(item, columnIds)
      if (card !== null) cards.push(card)
    }
  }
  return {
    version: 1,
    id: record['id'],
    name: sanitizeKanbanName(record['name']) ?? 'Default',
    rev,
    workflows: parseWorkflows(record['workflows'], record['workflow'], columns),
    columns,
    cards,
  }
}

/** Воркфлоу из JSON: валидные записи (колонка существует, текст непустой), дедуп по колонке.
 *  Старый формат (одна строка workflow) → один воркфлоу, привязанный к Todo (иначе первой колонке). */
function parseWorkflows(raw: unknown, legacy: unknown, columns: KanbanColumn[]): KanbanWorkflow[] {
  if (Array.isArray(raw)) {
    const out: KanbanWorkflow[] = []
    const seen = new Set<string>()
    for (const item of raw) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const record = item as Record<string, unknown>
      const columnId = record['columnId']
      const text = record['text']
      if (typeof columnId !== 'string' || seen.has(columnId)) continue
      if (!columns.some((column) => column.id === columnId)) continue
      if (typeof text !== 'string' || text.trim().length === 0) continue
      seen.add(columnId)
      out.push({ columnId, text: text.slice(0, KANBAN_WORKFLOW_MAX) })
    }
    return out
  }
  const text = typeof legacy === 'string' ? legacy.slice(0, KANBAN_WORKFLOW_MAX).trim() : ''
  if (text.length === 0) return []
  const todo = columns.find((column) => column.name === 'Todo') ?? columns[0]
  return [{ columnId: todo.id, text }]
}

export function createDefaultBoard(name = 'Default', id = newKanbanId('b')): KanbanBoard {
  const columns = KANBAN_DEFAULT_COLUMNS.map((columnName) => ({ id: newKanbanId('col'), name: columnName }))
  const todo = columns.find((column) => column.name === 'Todo')!
  return {
    version: 1,
    id,
    name,
    rev: 0,
    workflows: [{ columnId: todo.id, text: KANBAN_DEFAULT_WORKFLOW }],
    columns,
    cards: [],
  }
}

function columnIndex(board: KanbanBoard, columnId: string): number {
  const index = board.columns.findIndex((column) => column.id === columnId)
  if (index < 0) throw new Error(`Column not found: ${columnId}`)
  return index
}

function cardIndex(board: KanbanBoard, cardId: string): number {
  const index = board.cards.findIndex((card) => card.id === cardId)
  if (index < 0) throw new Error(`Card not found: ${cardId}`)
  return index
}

/** order в колонке → 0..n-1 (стабильно по текущему порядку); карточки копируются. */
function reindexedCards(cards: KanbanCard[], columnId: string): KanbanCard[] {
  const inColumn = cards.filter((card) => card.columnId === columnId).sort((a, b) => a.order - b.order)
  const orders = new Map<string, number>()
  inColumn.forEach((card, index) => {
    orders.set(card.id, index)
  })
  return cards.map((card) => (orders.has(card.id) ? { ...card, order: orders.get(card.id)! } : card))
}

function withCard(board: KanbanBoard, card: KanbanCard): KanbanBoard {
  return { ...board, cards: board.cards.map((existing) => (existing.id === card.id ? card : existing)) }
}

function backlogColumnId(board: KanbanBoard): string {
  const backlog = board.columns.find((column) => column.name === 'Backlog')
  return (backlog ?? board.columns[0]).id
}

export interface CardCreateInput {
  title: string
  description?: string
  columnId?: string
  now?: string
}

export function applyCardCreate(board: KanbanBoard, input: CardCreateInput): KanbanBoard {
  const title = sanitizeKanbanTitle(input.title)
  if (title === null) throw new Error('Invalid card title')
  const columnId = input.columnId ?? backlogColumnId(board)
  columnIndex(board, columnId)
  const now = input.now ?? new Date().toISOString()
  const order = board.cards.filter((card) => card.columnId === columnId).length
  const card: KanbanCard = {
    id: newKanbanId('c'),
    title,
    description: input.description?.slice(0, KANBAN_DESCRIPTION_MAX) ?? '',
    columnId,
    order,
    createdAt: now,
    updatedAt: now,
    images: [],
    comments: [],
  }
  return { ...board, cards: [...board.cards, card] }
}

export interface CardUpdateInput {
  id: string
  title?: string
  description?: string
  /** Полная замена списка картинок (пути внутри .piwright/kanban); undefined — не трогать. */
  images?: string[]
  now?: string
}

export function applyCardUpdate(board: KanbanBoard, input: CardUpdateInput): KanbanBoard {
  const index = cardIndex(board, input.id)
  const card = board.cards[index]
  const title = input.title === undefined ? card.title : sanitizeKanbanTitle(input.title)
  if (title === null) throw new Error('Invalid card title')
  const next: KanbanCard = {
    ...card,
    title,
    description: input.description === undefined ? card.description : input.description.slice(0, KANBAN_DESCRIPTION_MAX),
    images: input.images === undefined ? card.images : input.images.filter(isValidKanbanImagePath),
    updatedAt: input.now ?? new Date().toISOString(),
  }
  return withCard(board, next)
}

export function applyCardDelete(board: KanbanBoard, cardId: string): KanbanBoard {
  cardIndex(board, cardId)
  return { ...board, cards: board.cards.filter((card) => card.id !== cardId) }
}

export interface CardMoveInput {
  id: string
  columnId: string
  /** Позиция в целевой колонке; по умолчанию — в конец. */
  index?: number
  now?: string
}

export function applyCardMove(board: KanbanBoard, input: CardMoveInput): KanbanBoard {
  const sourceIndex = cardIndex(board, input.id)
  columnIndex(board, input.columnId)
  const card = board.cards[sourceIndex]
  const rest = board.cards.filter((existing) => existing.id !== input.id)
  const targetCount = rest.filter((existing) => existing.columnId === input.columnId).length
  const index = input.index === undefined ? targetCount : Math.max(0, Math.min(input.index, targetCount))
  let inserted = 0
  const cards: KanbanCard[] = []
  const movedCard = (): KanbanCard => ({ ...card, columnId: input.columnId, order: index, updatedAt: input.now ?? new Date().toISOString() })
  for (const existing of rest) {
    if (existing.columnId === input.columnId && inserted === index) {
      cards.push(movedCard())
      inserted += 1
    }
    cards.push(existing)
    if (existing.columnId === input.columnId) inserted += 1
  }
  if (inserted === index) cards.push(movedCard())
  let next: KanbanBoard = { ...board, cards: reindexedCards(cards, input.columnId) }
  if (card.columnId !== input.columnId) next = { ...next, cards: reindexedCards(next.cards, card.columnId) }
  return next
}

export interface CardCommentInput {
  id: string
  comment: KanbanComment
  now?: string
}

function mergeCardSessions(existing: KanbanCardSession[] | undefined, comment: KanbanComment): KanbanCardSession[] | undefined {
  const session = comment.session
  if (session === undefined) return existing
  const list = existing ?? []
  if (list.some((item) => item.id === session.id)) return existing
  return [...list, { id: session.id, title: session.title, at: comment.at }]
}

function mergeCardCommits(existing: KanbanCardCommit[] | undefined, comment: KanbanComment): KanbanCardCommit[] | undefined {
  if (comment.commits === undefined || comment.commits.length === 0) return existing
  const list = existing ?? []
  const known = new Set(list.map((item) => item.hash))
  const added = comment.commits
    .filter((commit) => !known.has(commit.hash))
    .map((commit) => ({ hash: commit.hash, message: commit.message, at: comment.at }))
  return added.length === 0 ? existing : [...list, ...added]
}

export interface CardQaInput {
  cardId: string
  entries: KanbanQaEntry[]
  now?: string
}

/** Дописать пары вопрос/ответ в конец card.qa; лишние старые записи вытесняются. */
export function applyCardQa(board: KanbanBoard, input: CardQaInput): KanbanBoard {
  const card = board.cards.find((item) => item.id === input.cardId)
  if (card === undefined) throw new Error(`Card not found: ${input.cardId}`)
  if (input.entries.length === 0) return board
  const merged = [...(card.qa ?? []), ...input.entries].slice(-KANBAN_QA_ENTRIES_MAX)
  const next: KanbanCard = {
    ...card,
    qa: merged,
    updatedAt: input.now ?? new Date().toISOString(),
  }
  return withCard(board, next)
}

/** Чеклист карточки: пункты добавляет агент и пользователь, done отмечает только пользователь. */
function cardChecklist(board: KanbanBoard, cardId: string, fn: (items: KanbanChecklistItem[]) => KanbanChecklistItem[]): KanbanBoard {
  const card = board.cards.find((item) => item.id === cardId)
  if (card === undefined) throw new Error(`Card not found: ${cardId}`)
  const next: KanbanCard = {
    ...card,
    checklist: fn(card.checklist ?? []),
    updatedAt: new Date().toISOString(),
  }
  return withCard(board, next)
}

export interface ChecklistAddInput {
  cardId: string
  /** Тексты новых пунктов; каждый 1–KANBAN_CHECKLIST_ITEM_MAX после trim. */
  texts: string[]
}

/** Добавить пункты в конец чеклиста (done: false); больше KANBAN_CHECKLIST_MAX суммарно — ошибка. */
export function applyChecklistAdd(board: KanbanBoard, input: ChecklistAddInput): KanbanBoard {
  const texts = input.texts
    .map((text) => sanitizeKanbanText(text, KANBAN_CHECKLIST_ITEM_MAX))
    .filter((text): text is string => text !== null)
  if (texts.length === 0) throw new Error('Invalid checklist item text')
  return cardChecklist(board, input.cardId, (items) => {
    if (items.length + texts.length > KANBAN_CHECKLIST_MAX) throw new Error(`Checklist is full (max ${KANBAN_CHECKLIST_MAX} items)`)
    return [...items, ...texts.map((text) => ({ id: newKanbanId('k'), text, done: false }))]
  })
}

export interface ChecklistUpdateInput {
  cardId: string
  itemId: string
  text: string
}

export function applyChecklistUpdate(board: KanbanBoard, input: ChecklistUpdateInput): KanbanBoard {
  const text = sanitizeKanbanText(input.text, KANBAN_CHECKLIST_ITEM_MAX)
  if (text === null) throw new Error('Invalid checklist item text')
  if (!isValidKanbanId(input.itemId, 'k')) throw new Error(`Invalid checklist item id: ${input.itemId}`)
  return cardChecklist(board, input.cardId, (items) => {
    if (!items.some((item) => item.id === input.itemId)) throw new Error(`Checklist item not found: ${input.itemId}`)
    return items.map((item) => (item.id === input.itemId ? { ...item, text } : item))
  })
}

export function applyChecklistRemove(board: KanbanBoard, input: { cardId: string; itemId: string }): KanbanBoard {
  if (!isValidKanbanId(input.itemId, 'k')) throw new Error(`Invalid checklist item id: ${input.itemId}`)
  return cardChecklist(board, input.cardId, (items) => {
    if (!items.some((item) => item.id === input.itemId)) throw new Error(`Checklist item not found: ${input.itemId}`)
    return items.filter((item) => item.id !== input.itemId)
  })
}

export interface ChecklistToggleInput {
  cardId: string
  itemId: string
  done: boolean
}

/** Отметить пункт: только путь пользователя (IPC UI); у агента тула toggle нет. */
export function applyChecklistToggle(board: KanbanBoard, input: ChecklistToggleInput): KanbanBoard {
  if (!isValidKanbanId(input.itemId, 'k')) throw new Error(`Invalid checklist item id: ${input.itemId}`)
  return cardChecklist(board, input.cardId, (items) => {
    if (!items.some((item) => item.id === input.itemId)) throw new Error(`Checklist item not found: ${input.itemId}`)
    return items.map((item) => (item.id === input.itemId ? { ...item, done: input.done } : item))
  })
}

/** Card blocks list: A blocks B; targets may live on another board (boardId) or in another repo (project). */
function cardBlocks(board: KanbanBoard, cardId: string, fn: (items: KanbanBlockRef[]) => KanbanBlockRef[]): KanbanBoard {
  const card = board.cards.find((item) => item.id === cardId)
  if (card === undefined) throw new Error(`Card not found: ${cardId}`)
  const blocks = fn(card.blocks ?? [])
  const next: KanbanCard = {
    ...card,
    blocks: blocks.length > 0 ? blocks : undefined,
    updatedAt: new Date().toISOString(),
  }
  return withCard(board, next)
}

function cardBlockedBy(board: KanbanBoard, cardId: string, fn: (items: KanbanBlockRef[]) => KanbanBlockRef[]): KanbanBoard {
  const card = board.cards.find((item) => item.id === cardId)
  if (card === undefined) throw new Error(`Card not found: ${cardId}`)
  const blockedBy = fn(card.blockedBy ?? [])
  const next: KanbanCard = {
    ...card,
    blockedBy: blockedBy.length > 0 ? blockedBy : undefined,
    updatedAt: new Date().toISOString(),
  }
  return withCard(board, next)
}

export interface BlocksAddInput {
  cardId: string
  /** Targets; id/at are generated here, title is the snapshot. */
  entries: { cardId: string; boardId?: string; project?: string; title: string }[]
}

/** Append targets to the end; duplicate (project|boardId|cardId) is skipped, self-block and overflow are errors. */
export function applyBlocksAdd(board: KanbanBoard, input: BlocksAddInput): KanbanBoard {
  const entries: KanbanBlockRef[] = input.entries.map((entry) => {
    if (!isValidKanbanId(entry.cardId, 'c')) throw new Error(`Invalid block target id: ${entry.cardId}`)
    if (entry.boardId !== undefined && !isValidKanbanId(entry.boardId, 'b')) throw new Error(`Invalid block target board: ${entry.boardId}`)
    if (entry.project !== undefined && (entry.project.length === 0 || entry.project.length > KANBAN_BLOCK_PROJECT_MAX)) {
      throw new Error('Invalid block target project')
    }
    const title = sanitizeKanbanText(entry.title, KANBAN_TITLE_MAX)
    if (title === null) throw new Error('Invalid block target title')
    return {
      id: newKanbanId('x'),
      cardId: entry.cardId,
      ...(entry.boardId !== undefined ? { boardId: entry.boardId } : {}),
      ...(entry.project !== undefined ? { project: entry.project } : {}),
      title,
      at: new Date().toISOString(),
    }
  })
  const source = board.cards.find((card) => card.id === input.cardId)
  if (source === undefined) throw new Error(`Card not found: ${input.cardId}`)
  const added: KanbanBlockRef[] = []
  const next = cardBlocks(board, input.cardId, (items) => {
    const known = new Set(items.map((item) => `${item.project ?? ''}|${item.boardId ?? ''}|${item.cardId}`))
    for (const entry of entries) {
      if (entry.project === undefined && entry.boardId === undefined && entry.cardId === input.cardId) {
        throw new Error('A card cannot block itself')
      }
      const key = `${entry.project ?? ''}|${entry.boardId ?? ''}|${entry.cardId}`
      if (known.has(key)) continue
      known.add(key)
      added.push(entry)
    }
    if (items.length + added.length > KANBAN_BLOCKS_MAX) throw new Error(`Blocks list is full (max ${KANBAN_BLOCKS_MAX})`)
    return [...items, ...added]
  })
  let result = next
  for (const entry of added) {
    if (entry.project !== undefined || entry.boardId !== undefined) continue
    result = applyBlockedByAdd(result, entry.cardId, [{ id: entry.id, cardId: input.cardId, title: source.title, at: entry.at }])
  }
  return result
}

export function applyBlocksRemove(board: KanbanBoard, input: { cardId: string; itemId: string }): KanbanBoard {
  if (!isValidKanbanId(input.itemId, 'x')) throw new Error(`Invalid block item id: ${input.itemId}`)
  let removed: KanbanBlockRef | undefined
  const next = cardBlocks(board, input.cardId, (items) => {
    removed = items.find((item) => item.id === input.itemId)
    if (removed === undefined) throw new Error(`Block not found: ${input.itemId}`)
    return items.filter((item) => item.id !== input.itemId)
  })
  if (removed !== undefined && removed.project === undefined && removed.boardId === undefined) {
    return applyBlockedByRemove(next, removed.cardId, removed.id)
  }
  return next
}

export function applyBlockedByAdd(board: KanbanBoard, cardId: string, entries: KanbanBlockRef[]): KanbanBoard {
  return cardBlockedBy(board, cardId, (items) => {
    const known = new Set(items.map((item) => `${item.project ?? ''}|${item.boardId ?? ''}|${item.cardId}`))
    const added: KanbanBlockRef[] = []
    for (const entry of entries) {
      const key = `${entry.project ?? ''}|${entry.boardId ?? ''}|${entry.cardId}`
      if (known.has(key)) continue
      known.add(key)
      added.push(entry)
    }
    return [...items, ...added]
  })
}

export function applyBlockedByRemove(board: KanbanBoard, cardId: string, itemId: string): KanbanBoard {
  if (!isValidKanbanId(itemId, 'x')) throw new Error(`Invalid block item id: ${itemId}`)
  return cardBlockedBy(board, cardId, (items) => {
    if (!items.some((item) => item.id === itemId)) throw new Error(`Block not found: ${itemId}`)
    return items.filter((item) => item.id !== itemId)
  })
}

export function applyCardComment(board: KanbanBoard, input: CardCommentInput): KanbanBoard {
  const index = cardIndex(board, input.id)
  const card = board.cards[index]
  const next: KanbanCard = {
    ...card,
    comments: [...card.comments, input.comment],
    sessions: mergeCardSessions(card.sessions, input.comment),
    commits: mergeCardCommits(card.commits, input.comment),
    updatedAt: input.now ?? new Date().toISOString(),
  }
  return withCard(board, next)
}

export interface CommentUpdateInput {
  cardId: string
  commentId: string
  text: string
  /** Полная замена списка картинок (пути внутри .piwright/kanban); undefined — не трогать. */
  images?: string[]
  now?: string
}

/** Правка только своего (author === 'user') комментария; агентские не трогаем. */
export function applyCommentUpdate(board: KanbanBoard, input: CommentUpdateInput): KanbanBoard {
  const card = board.cards.find((item) => item.id === input.cardId)
  if (card === undefined) throw new Error(`Card not found: ${input.cardId}`)
  const comment = card.comments.find((item) => item.id === input.commentId)
  if (comment === undefined) throw new Error(`Comment not found: ${input.commentId}`)
  if (comment.author !== 'user') throw new Error('Only user comments can be edited')
  const text = sanitizeKanbanText(input.text, KANBAN_COMMENT_MAX)
  if (text === null) throw new Error('Invalid comment text')
  const nextComment: KanbanComment = {
    ...comment,
    text,
    ...(input.images !== undefined ? { images: input.images.filter(isValidKanbanImagePath) } : {}),
  }
  const next: KanbanCard = {
    ...card,
    comments: card.comments.map((item) => (item.id === input.commentId ? nextComment : item)),
    updatedAt: input.now ?? new Date().toISOString(),
  }
  return withCard(board, next)
}

/** Удаление только своего (author === 'user') комментария. */
export function applyCommentDelete(board: KanbanBoard, input: { cardId: string; commentId: string }): KanbanBoard {
  const card = board.cards.find((item) => item.id === input.cardId)
  if (card === undefined) throw new Error(`Card not found: ${input.cardId}`)
  const comment = card.comments.find((item) => item.id === input.commentId)
  if (comment === undefined) throw new Error(`Comment not found: ${input.commentId}`)
  if (comment.author !== 'user') throw new Error('Only user comments can be deleted')
  const next: KanbanCard = {
    ...card,
    comments: card.comments.filter((item) => item.id !== input.commentId),
    updatedAt: new Date().toISOString(),
  }
  return withCard(board, next)
}

export function applyColumnCreate(board: KanbanBoard, name: string): KanbanBoard {
  const columnName = sanitizeKanbanName(name)
  if (columnName === null) throw new Error('Invalid column name')
  return { ...board, columns: [...board.columns, { id: newKanbanId('col'), name: columnName }] }
}

export function applyColumnRename(board: KanbanBoard, input: { id: string; name: string }): KanbanBoard {
  columnIndex(board, input.id)
  const columnName = sanitizeKanbanName(input.name)
  if (columnName === null) throw new Error('Invalid column name')
  return {
    ...board,
    columns: board.columns.map((column) => (column.id === input.id ? { ...column, name: columnName } : column)),
  }
}

/** Карточки удаляемой колонки переезжают в Backlog (иначе в первую колонку), в конец. */
export function applyColumnDelete(board: KanbanBoard, columnId: string): KanbanBoard {
  columnIndex(board, columnId)
  if (board.columns.length === 1) throw new Error('Cannot delete the last column')
  const targetId = backlogColumnId(board) === columnId ? board.columns.find((column) => column.id !== columnId)!.id : backlogColumnId(board)
  const now = new Date().toISOString()
  const moved = board.cards
    .filter((card) => card.columnId === columnId)
    .sort((a, b) => a.order - b.order)
    .map((card) => ({ ...card, columnId: targetId, updatedAt: now }))
  const targetCount = board.cards.filter((card) => card.columnId === targetId).length
  moved.forEach((card, index) => {
    card.order = targetCount + index
  })
  return {
    ...board,
    columns: board.columns.filter((column) => column.id !== columnId),
    cards: [...board.cards.filter((card) => card.columnId !== columnId), ...moved],
  }
}

/** Очистка колонки: все её карточки удаляются. */
export function applyColumnClear(board: KanbanBoard, columnId: string): KanbanBoard {
  columnIndex(board, columnId)
  return { ...board, cards: board.cards.filter((card) => card.columnId !== columnId) }
}

export interface ColumnCardsMoveInput {
  id: string
  targetColumnId: string
  now?: string
}

/** Все карточки колонки переезжают в целевую (в конец, относительный порядок сохраняется). */
export function applyColumnCardsMove(board: KanbanBoard, input: ColumnCardsMoveInput): KanbanBoard {
  columnIndex(board, input.id)
  columnIndex(board, input.targetColumnId)
  if (input.id === input.targetColumnId) return board
  const now = input.now ?? new Date().toISOString()
  const moved = board.cards
    .filter((card) => card.columnId === input.id)
    .sort((a, b) => a.order - b.order)
    .map((card) => ({ ...card, columnId: input.targetColumnId, updatedAt: now }))
  const targetCount = board.cards.filter((card) => card.columnId === input.targetColumnId).length
  moved.forEach((card, index) => {
    card.order = targetCount + index
  })
  return { ...board, cards: [...board.cards.filter((card) => card.columnId !== input.id), ...moved] }
}

export function applyColumnMove(board: KanbanBoard, input: { id: string; index: number }): KanbanBoard {
  columnIndex(board, input.id)
  const index = Math.max(0, Math.min(input.index, board.columns.length - 1))
  const columns = board.columns.filter((column) => column.id !== input.id)
  columns.splice(index, 0, board.columns.find((column) => column.id === input.id)!)
  return { ...board, columns }
}

/** Создание/замена воркфлоу колонки (один на колонку): существующий заменяется, нового — append в конец. */
export function applyWorkflowSet(board: KanbanBoard, columnId: string, text: string): KanbanBoard {
  columnIndex(board, columnId)
  const trimmed = text.trim()
  if (trimmed.length === 0) throw new Error('Invalid workflow text')
  const next: KanbanWorkflow = { columnId, text: trimmed.slice(0, KANBAN_WORKFLOW_MAX) }
  const exists = board.workflows.some((item) => item.columnId === columnId)
  return {
    ...board,
    workflows: exists ? board.workflows.map((item) => (item.columnId === columnId ? next : item)) : [...board.workflows, next],
  }
}

export function applyWorkflowDelete(board: KanbanBoard, columnId: string): KanbanBoard {
  return { ...board, workflows: board.workflows.filter((item) => item.columnId !== columnId) }
}

export interface WorkflowImportSection {
  name: string
  text: string
}

const WORKFLOW_HEADING_REGEX = /^# (.+)$/
const WORKFLOW_BODY_HEADING_LIKE_REGEX = /^(?:\\)*# /
const WORKFLOW_BODY_ESCAPED_REGEX = /^\\+# /

export function serializeWorkflowMarkdown(board: KanbanBoard): string {
  const lines: string[] = []
  for (const column of board.columns) {
    if (column.name.includes('\n') || column.name.includes('\r')) throw new Error('Column name cannot contain line breaks')
    lines.push(`# ${column.name}`)
    const workflow = board.workflows.find((item) => item.columnId === column.id)
    if (workflow === undefined) continue
    for (const line of workflow.text.split('\n')) {
      lines.push(WORKFLOW_BODY_HEADING_LIKE_REGEX.test(line) ? `\\${line}` : line)
    }
  }
  return `${lines.join('\n')}\n`
}

export function parseWorkflowMarkdown(markdown: string): WorkflowImportSection[] {
  const text = markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown
  const sections: WorkflowImportSection[] = []
  let name: string | null = null
  let body: string[] = []
  const flush = (): void => {
    if (name !== null) sections.push({ name, text: body.join('\n').trim() })
    body = []
  }
  for (const line of text.split(/\r\n|\n/)) {
    const heading = WORKFLOW_HEADING_REGEX.exec(line)
    if (heading !== null) {
      flush()
      name = sanitizeKanbanName(heading[1])
      if (name === null) throw new Error('Invalid workflow column name')
      if (sections.some((item) => item.name === name)) throw new Error(`Duplicate workflow column: ${name}`)
      continue
    }
    if (name === null) {
      if (line.trim().length > 0) throw new Error('Unexpected text before the first column heading')
      continue
    }
    body.push(WORKFLOW_BODY_ESCAPED_REGEX.test(line) ? line.slice(1) : line)
  }
  flush()
  if (sections.length === 0) throw new Error('No column headings in file')
  for (const section of sections) {
    if (section.text.length > KANBAN_WORKFLOW_MAX) throw new Error('Workflow text is too long')
  }
  return sections
}

export function applyWorkflowImport(board: KanbanBoard, sections: readonly WorkflowImportSection[]): KanbanBoard {
  const names = new Set<string>()
  for (const section of sections) {
    const name = sanitizeKanbanName(section.name)
    if (name === null) throw new Error('Invalid workflow column name')
    if (section.text.trim().length > KANBAN_WORKFLOW_MAX) throw new Error('Workflow text is too long')
    if (names.has(name)) throw new Error(`Duplicate workflow column: ${name}`)
    names.add(name)
  }
  let next = board
  let leftId: string | null = null
  for (const section of sections) {
    const name = sanitizeKanbanName(section.name)!
    const column = next.columns.find((item) => item.name === name)
    if (column !== undefined) {
      leftId = column.id
      next = section.text.trim().length === 0 ? applyWorkflowDelete(next, column.id) : applyWorkflowSet(next, column.id, section.text)
      continue
    }
    const created = applyColumnCreate(next, name)
    const newColumn = created.columns[created.columns.length - 1]
    const columns = created.columns.slice(0, -1)
    columns.splice(leftId === null ? 0 : columns.findIndex((item) => item.id === leftId) + 1, 0, newColumn)
    next = { ...created, columns }
    if (section.text.trim().length > 0) next = applyWorkflowSet(next, newColumn.id, section.text)
    leftId = newColumn.id
  }
  return next
}

export function applyBoardRename(board: KanbanBoard, name: string): KanbanBoard {
  const boardName = sanitizeKanbanName(name)
  if (boardName === null) throw new Error('Invalid board name')
  return { ...board, name: boardName }
}

/** Хранилище досок для CAS. write бросает KanbanConflictError, если rev на диске уже другой. */
export interface KanbanBoardStore {
  read(boardId: string): Promise<KanbanBoard | null>
  write(board: KanbanBoard): Promise<void>
}

export class KanbanConflictError extends Error {
  constructor() {
    super('Kanban board changed concurrently')
    this.name = 'KanbanConflictError'
  }
}

/** UI прислал устаревший rev снимка: мутация с полными заменами полей (описание, картинки)
 *  затёрла бы правки агента. Не ретраится — доску нужно перечитать. */
export class KanbanStaleRevError extends Error {
  constructor(expected: number, actual: number) {
    super(`Board has changed (snapshot rev ${expected}, actual ${actual}) — refresh the board and retry`)
    this.name = 'KanbanStaleRevError'
  }
}

/** Текст ошибки — отклонённая по устаревшему rev мутация (renderer распознаёт для авто-повтора). */
export function isStaleRevErrorText(text: string | null | undefined): boolean {
  return typeof text === 'string' && text.startsWith('Board has changed')
}

export const KANBAN_CAS_MAX_ATTEMPTS = 10

function casDelay(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 30 + attempt * 40 + Math.random() * 150))
}

/** CAS-мутация: read → mutate → write; конфликт rev — перечитать и повторить (до 10 попыток).
 *  mutate вернул null или тот же объект доски — записи нет, возвращается value/null. */
export async function casMutate<T>(
  store: KanbanBoardStore,
  boardId: string,
  mutate: (board: KanbanBoard) => { board: KanbanBoard; value: T } | null,
): Promise<T | null> {
  for (let attempt = 0; attempt < KANBAN_CAS_MAX_ATTEMPTS; attempt += 1) {
    const current = await store.read(boardId)
    if (current === null) throw new Error(`Board not found: ${boardId}`)
    const outcome = mutate(current)
    if (outcome === null || outcome.board === current) return outcome === null ? null : outcome.value
    try {
      await store.write({ ...outcome.board, rev: current.rev + 1 })
      return outcome.value
    } catch (error) {
      if (!(error instanceof KanbanConflictError)) throw error
      await casDelay(attempt)
    }
  }
  throw new Error(`Kanban CAS failed after ${KANBAN_CAS_MAX_ATTEMPTS} attempts: ${boardId}`)
}

/** Ключ карточки в kanbanCardAttention. */
export function cardAttentionKey(boardId: string, cardId: string): string {
  return `${boardId}\u0000${cardId}`
}

/** Санитайзер settings.kanbanCardAttention: строковые ключи проекта, дедуп непустых строк,
 *  пустые записи выкидываются (файл настроек не разрастается). */
export function mergeKanbanCardAttention(value: unknown): Record<string, KanbanCardAttention> {
  const out: Record<string, KanbanCardAttention> = {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (key.length === 0 || raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const entry: KanbanCardAttention = { sessions: [], dismissed: [] }
    for (const field of ['sessions', 'dismissed'] as const) {
      const list = (raw as Record<string, unknown>)[field]
      if (!Array.isArray(list)) continue
      const seen = new Set<string>()
      for (const item of list) if (typeof item === 'string' && item.length > 0) seen.add(item)
      entry[field] = [...seen]
    }
    if (entry.sessions.length > 0 || entry.dismissed.length > 0) out[key] = entry
  }
  return out
}

/** Сессия карточки, которой светится зелёная точка: непрочитанная закрытая сессия,
 *  ещё не снятая открытием карточки; newest — с самым поздним комментарием. */
export function attentionSessionOfCard(
  card: KanbanCard,
  boardId: string,
  attention: KanbanCardAttention | undefined,
): KanbanCardSession | null {
  if (attention === undefined || attention.sessions.length === 0) return null
  if (attention.dismissed.includes(cardAttentionKey(boardId, card.id))) return null
  const pending = new Set(attention.sessions)
  const hit = (card.sessions ?? [])
    .filter((s) => pending.has(s.id))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))[0]
  return hit ?? null
}
