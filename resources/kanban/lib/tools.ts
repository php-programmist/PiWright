/** Логика тулов карточек канбана (spec/kanban-plan.md §2, §5). Не зависит от pi —
 *  регистрация в index.ts, тесты гоняют функции напрямую с tmp-каталогами. */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import {
  applyBlockedByAdd,
  applyBlockedByRemove,
  applyBlocksAdd,
  applyBlocksRemove,
  applyCardComment,
  applyCardCreate,
  applyCardMove,
  applyCardUpdate,
  applyChecklistAdd,
  applyChecklistRemove,
  applyChecklistUpdate,
  applyColumnCreate,
  applyColumnDelete,
  applyColumnMove,
  applyColumnRename,
  applyWorkflowSet,
  casMutate,
  isValidKanbanId,
  isValidKanbanImagePath,
  kanbanBlockKey,
  KANBAN_CHECKLIST_ITEM_MAX,
  KANBAN_COMMENT_MAX,
  KANBAN_ROLE_MAX,
  KANBAN_WORKFLOW_MAX,
  newKanbanId,
  sanitizeKanbanText,
  sanitizeKanbanTitle,
  type KanbanBlockRef,
  type KanbanBoard,
  type KanbanCard,
  type KanbanColumn,
  type KanbanComment,
  type KanbanCommitRef
} from './core'
import { boardsDir, createFsStore, findBoard, readBoard } from './store'
import { resolveKanbanRoot } from './root'

export interface KanbanToolEnv {
  cwd: string
  session?: { id: string; name?: string }
}

export interface KanbanToolResult {
  text: string
  details?: Record<string, unknown>
  images?: { data: string; mimeType: string }[]
}

interface BoardContext {
  root: string
  dir: string
  board: KanbanBoard
}

async function projectCwd(cwd: string, project?: string): Promise<string> {
  if (project === undefined || project.trim() === '') return cwd
  const target = resolve(cwd, project.trim())
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(target)
  } catch {
    throw new Error(`Project folder not found: ${target}`)
  }
  if (!info.isDirectory()) throw new Error(`Project folder is not a directory: ${target}`)
  return target
}

async function boardContext(
  env: KanbanToolEnv,
  boardParam?: string,
  project?: string,
  createDefault = false
): Promise<BoardContext> {
  // Stat first: resolveKanbanRoot falls back to cwd when git fails, and mkdir would create a missing folder.
  const root = await resolveKanbanRoot(await projectCwd(env.cwd, project))
  const foreign = project !== undefined && project.trim() !== ''
  const board = await findBoard(root, boardParam, { createDefault: !foreign || createDefault })
  return { root, dir: boardsDir(root), board }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function findColumn(board: KanbanBoard, param: string): KanbanColumn | null {
  const needle = param.trim().toLowerCase()
  return board.columns.find((column) => column.id === param || column.name.toLowerCase() === needle) ?? null
}

function columnNames(board: KanbanBoard): string {
  return board.columns.map((column) => column.name).join(', ')
}

function cardLine(board: KanbanBoard, card: KanbanCard): string {
  const column = board.columns.find((item) => item.id === card.columnId)
  return `- ${card.id} [${column?.name ?? card.columnId}] ${card.title}`
}

function requireCardId(id: string): string | null {
  return isValidKanbanId(id, 'c') ? id : null
}

const ATTACHMENT_NAME_MAX = 80

function sanitizeAttachmentFileName(path: string): string {
  const base = basename(path).replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, ATTACHMENT_NAME_MAX)
  return base.length > 0 ? base : 'image.bin'
}

/** Копия файлов картинок в `.piwright/kanban/attachments/`; пути в карточке — `attachments/<name>`.
 *  Запись через 'wx' (атомарный create) — два агента с одним именем не затирают файл друг друга. */
async function copyAttachments(
  root: string,
  cwd: string,
  paths: unknown
): Promise<{ copied: string[]; failed: string[] }> {
  const copied: string[] = []
  const failed: string[] = []
  if (!Array.isArray(paths)) return { copied, failed }
  const dir = join(boardsDir(root), 'attachments')
  for (const item of paths) {
    if (typeof item !== 'string' || item.trim() === '') continue
    const source = resolve(cwd, item.trim())
    try {
      const info = await stat(source)
      if (!info.isFile()) throw new Error('not a file')
      await mkdir(dir, { recursive: true })
      const bytes = await readFile(source)
      const base = sanitizeAttachmentFileName(source)
      const ext = extname(base)
      const stem = ext.length > 0 ? base.slice(0, -ext.length) : base
      let written = false
      for (let i = 0; i < 1000 && !written; i += 1) {
        const name = i === 0 ? base : `${stem}-${i}${ext}`
        try {
          await writeFile(join(dir, name), bytes, { flag: 'wx' })
          copied.push(`attachments/${name}`)
          written = true
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        }
      }
      if (!written) throw new Error('no free attachment name')
    } catch {
      failed.push(item.trim())
    }
  }
  return { copied, failed }
}

const IMAGE_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp'
}

const MAX_INLINE_IMAGES = 10

interface InlineImage {
  data: string
  mimeType: string
}

/** Картинки вложений (пути `attachments/<name>` внутри boardsDir) → base64-блоки для модели и
 *  строки-описания. Относительный путь `attachments/...` от cwd агента не читается, поэтому в
 *  строках печатается абсолютный путь — fallback для read, когда inline-блок не загружен. */
async function loadInlineImages(
  root: string,
  paths: string[]
): Promise<{ images: InlineImage[]; lines: string[] }> {
  const images: InlineImage[] = []
  const lines: string[] = []
  const dir = boardsDir(root)
  for (const path of paths) {
    if (!isValidKanbanImagePath(path)) {
      lines.push(`- ${path} — not an attachments image path`)
      continue
    }
    const absPath = join(dir, path)
    const mimeType = IMAGE_MIME[extname(path).slice(1).toLowerCase()]
    if (mimeType === undefined) {
      lines.push(`- ${path} → ${absPath} — unsupported image format, read the file directly`)
      continue
    }
    if (images.length >= MAX_INLINE_IMAGES) {
      lines.push(`- ${path} → ${absPath} — not attached (inline image limit ${MAX_INLINE_IMAGES}), read the file directly`)
      continue
    }
    try {
      const bytes = await readFile(absPath)
      images.push({ data: bytes.toString('base64'), mimeType })
      lines.push(`- ${path} → ${absPath} (image #${images.length} below)`)
    } catch {
      lines.push(`- ${path} → ${absPath} — file not readable, read the file directly`)
    }
  }
  return { images, lines }
}

/** Блок «Images» в тексте тула: явное указание, что картинки уже в результате, плюс пути. */
function imagesSection(paths: string[], lines: string[]): string {
  if (paths.length === 0) return ''
  return (
    `\n\nImages (${paths.length}) — these files are attached to this tool result as image blocks; ` +
    `study them before starting work.\n${lines.join('\n')}`
  )
}

function commentImages(comment: KanbanComment): string[] {
  return comment.images
}

function renderComment(comment: KanbanComment): string {
  const refs: string[] = []
  if (comment.session !== undefined) refs.push(`session: ${comment.session.title} (${comment.session.id})`)
  if (comment.commits !== undefined) refs.push(`commits: ${comment.commits.map((commit) => commit.hash).join(', ')}`)
  if (comment.images.length > 0) refs.push(`images: ${comment.images.join(', ')}`)
  const author = comment.role !== undefined ? `${comment.author}/${comment.role}` : comment.author
  return `- [${author} ${comment.at}] ${comment.text}${refs.length > 0 ? `\n  ${refs.join(' · ')}` : ''}`
}

/** Комментарии карточки текстом + все картинки (карточка и комментарии) inline-блоками. */
async function commentsSection(
  root: string,
  card: KanbanCard
): Promise<{ text: string; images: InlineImage[] }> {
  const paths = [...card.images, ...card.comments.flatMap(commentImages)]
  const { images, lines } = await loadInlineImages(root, paths)
  let text = ''
  if (card.comments.length > 0) {
    text = `\n\nComments (${card.comments.length}):\n${card.comments.map(renderComment).join('\n')}`
  }
  return { text: text + imagesSection(paths, lines), images }
}

interface CommentRefs {
  sessionName?: string
  role?: string
  commits?: { hash: string; message?: string }[]
}

function buildComment(env: KanbanToolEnv, text: string, refs: CommentRefs, images: string[]): KanbanComment {
  const comment: KanbanComment = {
    id: newKanbanId('m'),
    author: 'agent',
    role: sanitizeKanbanText(refs.role, KANBAN_ROLE_MAX) ?? 'developer',
    text,
    images,
    at: new Date().toISOString()
  }
  const title = refs.sessionName?.trim() || env.session?.name?.trim() || ''
  if (env.session !== undefined && env.session.id.length > 0 && title.length > 0) {
    comment.session = { id: env.session.id, title }
  }
  const commits: KanbanCommitRef[] = (refs.commits ?? [])
    .filter((item) => item !== null && typeof item.hash === 'string' && item.hash.trim().length > 0)
    .map((item) => ({ hash: item.hash.trim(), message: (item.message ?? '').trim() }))
  if (commits.length > 0) comment.commits = commits
  return comment
}

function attachmentNote(copied: string[], failed: string[]): string {
  const parts: string[] = []
  if (copied.length > 0) parts.push(`Attached: ${copied.join(', ')}`)
  if (failed.length > 0) parts.push(`Failed to attach (file not found): ${failed.join(', ')}`)
  return parts.length > 0 ? `\n${parts.join('\n')}` : ''
}

/** Чеклист приёмки текстом: агент видит критерии и id пунктов; done меняет только пользователь. */
function checklistSection(card: KanbanCard): string {
  if ((card.checklist?.length ?? 0) === 0) return ''
  const items = card.checklist!
  const done = items.filter((item) => item.done).length
  const lines = items.map((item) => `- [${item.done ? 'x' : ' '}] ${item.text} (${item.id})`)
  return `\n\nChecklist (${done}/${items.length} done) — acceptance criteria; mark nothing yourself, the user checks items off during acceptance:\n${lines.join('\n')}`
}

/** Blocks-лист карточки текстом: нисходящие задачи; чужие цели — с тегом [project …] / [board …]. */
function blocksSection(card: KanbanCard): string {
  const items = card.blocks ?? []
  if (items.length === 0) return ''
  const lines = items.map((item) => {
    const tag = item.project !== undefined ? ` [project ${basename(item.project)}]` : item.boardId !== undefined ? ` [board ${item.boardId}]` : ''
    return `- ${item.title}${tag} (${item.id})`
  })
  return `\n\nBlocks (${items.length}) — tasks this card blocks; do not start them until this card is done:\n${lines.join('\n')}`
}

function blockedBySection(card: KanbanCard): string {
  const items = card.blockedBy ?? []
  if (items.length === 0) return ''
  const lines = items.map((item) => {
    const tag = item.project !== undefined ? ` [project ${basename(item.project)}]` : item.boardId !== undefined ? ` [board ${item.boardId}]` : ''
    return `- ${item.title}${tag} (${item.cardId})`
  })
  return `\n\nBlocked by (${items.length}) — cards that block this one; do not start it until they are done:\n${lines.join('\n')}`
}

const PICK_SESSION_NAME_MAX = 120

/** Same collapse/trim/120 as rename_session. Duplicated: the kanban extension is copied standalone and cannot import session-tools. */
function sessionNameFromTitle(title: string): string {
  return title.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, PICK_SESSION_NAME_MAX)
}

/** Читает задачу: с id — конкретную карточку, без id — первую по order в колонке.
 *  Карточку не перемещает. При id сессии пишет details.sessionName и один комментарий-ссылку. */
export async function kanbanPickTask(
  env: KanbanToolEnv,
  args: { board?: string; project?: string; column?: string; id?: string }
): Promise<KanbanToolResult> {
  let ctx: BoardContext
  try {
    ctx = await boardContext(env, args.board, args.project)
  } catch (err) {
    return { text: errorText(err) }
  }
  let card: KanbanCard
  let column: KanbanColumn
  if (args.id !== undefined && args.id.trim() !== '') {
    const cardId = requireCardId(args.id)
    if (cardId === null) return { text: `Invalid card id: ${args.id} (expected c-xxxxxxxx)` }
    const found = ctx.board.cards.find((item) => item.id === cardId)
    if (found === undefined) return { text: `Card not found: ${cardId} on board "${ctx.board.name}".` }
    card = found
    column = ctx.board.columns.find((item) => item.id === card.columnId) ?? {
      id: card.columnId,
      name: card.columnId
    }
    if (args.column !== undefined && args.column.trim() !== '') {
      const requested = findColumn(ctx.board, args.column)
      if (requested === null) {
        return { text: `Column not found: "${args.column}". Columns: ${columnNames(ctx.board)}` }
      }
      if (requested.id !== column.id) {
        return { text: `Card ${cardId} is in column "${column.name}", not "${requested.name}".` }
      }
    }
  } else {
    if (args.column === undefined || args.column.trim() === '') {
      return { text: 'Specify a column or a card id.' }
    }
    const found = findColumn(ctx.board, args.column)
    if (found === null) {
      return { text: `Column not found: "${args.column}". Columns: ${columnNames(ctx.board)}` }
    }
    column = found
    const first = ctx.board.cards
      .filter((item) => item.columnId === column.id)
      .sort((a, b) => a.order - b.order)[0]
    if (first === undefined) {
      return {
        text: `No cards to pick in column "${column.name}" on board "${ctx.board.name}".`,
        details: { picked: false }
      }
    }
    card = first
  }
  const sessionName = sessionNameFromTitle(card.title)
  const sessionId = env.session?.id.trim() ?? ''
  let sessionNote = ' No session id — rename and session-link comment skipped.'
  if (sessionId.length > 0 && sessionName.length > 0) {
    const already = card.comments.some((comment) => comment.session?.id === sessionId)
    if (already) {
      sessionNote = ` Session renamed to "${sessionName}". This session already has a comment on the card — no duplicate link added.`
    } else {
      const comment = buildComment(env, 'Session linked.', { sessionName }, [])
      try {
        await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => ({
          board: applyCardComment(board, { id: card.id, comment }),
          value: true
        }))
        card = { ...card, comments: [...card.comments, comment] }
        sessionNote =
          ` Session renamed to "${sessionName}". Session-link comment added.` +
          ' Do not call rename_session or add another session-link comment for this pick.'
      } catch (err) {
        sessionNote = ` Session rename requested as "${sessionName}", but the session-link comment failed: ${errorText(err)}`
      }
    }
  }
  const description = card.description.length > 0 ? `\n\nDescription:\n${card.description}` : ''
  const checklist = checklistSection(card)
  const blocks = blocksSection(card)
  const blockedBy = blockedBySection(card)
  const comments = await commentsSection(ctx.root, card)
  const workflow = ctx.board.workflows.find((item) => item.columnId === column.id)
  const workflowText = workflow !== undefined ? `\n\nWorkflow for column "${column.name}":\n${workflow.text}` : ''
  return {
    text:
      `Picked card ${card.id} "${card.title}" (column "${column.name}").` +
      ` The card is not moved — move it with kanban_move according to the workflow when appropriate.${sessionNote}${description}${checklist}${blocks}${blockedBy}${comments.text}${workflowText}`,
    details: {
      picked: true,
      cardId: card.id,
      title: card.title,
      columnId: column.id,
      ...(sessionId.length > 0 && sessionName.length > 0 ? { sessionName } : {})
    },
    images: comments.images
  }
}

export async function kanbanListCards(
  env: KanbanToolEnv,
  args: { board?: string; project?: string; column?: string; limit?: number }
): Promise<KanbanToolResult> {
  let ctx: BoardContext
  try {
    ctx = await boardContext(env, args.board, args.project)
  } catch (err) {
    return { text: errorText(err) }
  }
  const limit = Math.max(1, Math.min(Math.floor(args.limit ?? 20) || 20, 100))
  if (args.column !== undefined && args.column.trim() !== '') {
    const column = findColumn(ctx.board, args.column)
    if (column === null) {
      return { text: `Column not found: "${args.column}". Columns: ${columnNames(ctx.board)}` }
    }
    const cards = ctx.board.cards
      .filter((card) => card.columnId === column.id)
      .sort((a, b) => a.order - b.order)
      .slice(0, limit)
    const lines = cards.length > 0 ? cards.map((card) => cardLine(ctx.board, card)) : ['(empty)']
    return {
      text: `Board "${ctx.board.name}", column "${column.name}" (${cards.length}):\n${lines.join('\n')}`,
      details: { count: cards.length }
    }
  }
  const sections = ctx.board.columns.map((column) => {
    const cards = ctx.board.cards
      .filter((card) => card.columnId === column.id)
      .sort((a, b) => a.order - b.order)
    const shown = cards.slice(0, limit).map((card) => cardLine(ctx.board, card))
    const more = cards.length > shown.length ? `\n  …and ${cards.length - shown.length} more` : ''
    return `## ${column.name} (${cards.length})\n${shown.length > 0 ? shown.join('\n') + more : '(empty)'}`
  })
  return {
    text: `Board "${ctx.board.name}":\n${sections.join('\n\n')}`,
    details: { columns: ctx.board.columns.length, cards: ctx.board.cards.length }
  }
}

export async function kanbanSearch(env: KanbanToolEnv, args: { board?: string; project?: string; query: string }): Promise<KanbanToolResult> {
  let ctx: BoardContext
  try {
    ctx = await boardContext(env, args.board, args.project)
  } catch (err) {
    return { text: errorText(err) }
  }
  const query = args.query.trim().toLowerCase()
  if (query.length === 0) return { text: 'Empty search query.' }
  const words = query.split(/\s+/).filter((word) => word.length > 0)
  const scored = ctx.board.cards
    .map((card) => {
      const title = card.title.toLowerCase()
      const description = card.description.toLowerCase()
      let score = 0
      if (title.includes(query)) score += 3
      if (description.includes(query)) score += 1
      for (const word of words) {
        if (title.includes(word) || description.includes(word)) score += 1
      }
      return { card, score }
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10)
  if (scored.length === 0) {
    return { text: `No cards matching "${args.query}" on board "${ctx.board.name}".`, details: { count: 0 } }
  }
  const lines = scored.map((item) => cardLine(ctx.board, item.card))
  return {
    text: `Search "${args.query}" on board "${ctx.board.name}" (${scored.length}):\n${lines.join('\n')}`,
    details: { count: scored.length }
  }
}

export async function kanbanGetCard(env: KanbanToolEnv, args: { board?: string; project?: string; id: string }): Promise<KanbanToolResult> {
  const cardId = requireCardId(args.id)
  if (cardId === null) return { text: `Invalid card id: ${args.id} (expected c-xxxxxxxx)` }
  let ctx: BoardContext
  try {
    ctx = await boardContext(env, args.board, args.project)
  } catch (err) {
    return { text: errorText(err) }
  }
  const card = ctx.board.cards.find((item) => item.id === cardId)
  if (card === undefined) return { text: `Card not found: ${cardId} on board "${ctx.board.name}".` }
  const column = ctx.board.columns.find((item) => item.id === card.columnId)
  const parts: string[] = [
    `${card.id} "${card.title}"`,
    `Column: ${column?.name ?? card.columnId}`,
    `Created: ${card.createdAt} · Updated: ${card.updatedAt}`
  ]
  parts.push(`Description:\n${card.description.length > 0 ? card.description : '(empty)'}`)
  const checklist = checklistSection(card)
  if (checklist.length > 0) parts.push(checklist.trimStart())
  const blocks = blocksSection(card)
  if (blocks.length > 0) parts.push(blocks.trimStart())
  const blockedBy = blockedBySection(card)
  if (blockedBy.length > 0) parts.push(blockedBy.trimStart())
  if (card.comments.length > 0) {
    parts.push(`Comments (${card.comments.length}):\n${card.comments.map(renderComment).join('\n')}`)
  }
  const imagePaths = [...card.images, ...card.comments.flatMap(commentImages)]
  const { images, lines } = await loadInlineImages(ctx.root, imagePaths)
  const imagesText = imagesSection(imagePaths, lines).trim()
  if (imagesText.length > 0) parts.push(imagesText)
  return { text: parts.join('\n\n'), details: { cardId }, images }
}

export async function kanbanCreateCard(
  env: KanbanToolEnv,
  args: { board?: string; project?: string; title: string; description?: string; column?: string }
): Promise<KanbanToolResult> {
  const title = sanitizeKanbanTitle(args.title)
  if (title === null) return { text: 'Invalid card title: must be 1–300 characters after trim.' }
  let ctx: BoardContext
  try {
    ctx = await boardContext(env, args.board, args.project, true)
  } catch (err) {
    return { text: errorText(err) }
  }
  let columnId: string | undefined
  if (args.column !== undefined && args.column.trim() !== '') {
    const column = findColumn(ctx.board, args.column)
    if (column === null) return { text: `Column not found: "${args.column}". Columns: ${columnNames(ctx.board)}` }
    columnId = column.id
  }
  try {
    const card = await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => {
      const next = applyCardCreate(board, { title, description: args.description, columnId })
      return { board: next, value: next.cards[next.cards.length - 1] }
    })
    if (card === null) return { text: 'Failed to create card.' }
    const column = ctx.board.columns.find((item) => item.id === card.columnId)
    return {
      text: `Created card ${card.id} "${card.title}" in column "${column?.name ?? card.columnId}" on board "${ctx.board.name}".`,
      details: { cardId: card.id, columnId: card.columnId }
    }
  } catch (err) {
    return { text: errorText(err) }
  }
}

export async function kanbanUpdateCard(
  env: KanbanToolEnv,
  args: { board?: string; project?: string; id: string; title?: string; description?: string }
): Promise<KanbanToolResult> {
  const cardId = requireCardId(args.id)
  if (cardId === null) return { text: `Invalid card id: ${args.id} (expected c-xxxxxxxx)` }
  let ctx: BoardContext
  try {
    ctx = await boardContext(env, args.board, args.project)
  } catch (err) {
    return { text: errorText(err) }
  }
  try {
    const card = await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => {
      const next = applyCardUpdate(board, { id: cardId, title: args.title, description: args.description })
      return { board: next, value: next.cards.find((item) => item.id === cardId)! }
    })
    return { text: `Updated card ${cardId} "${card?.title}" on board "${ctx.board.name}".`, details: { cardId } }
  } catch (err) {
    return { text: errorText(err) }
  }
}

export async function kanbanComment(
  env: KanbanToolEnv,
  args: {
    board?: string
    project?: string
    id: string
    text: string
    sessionName?: string
    role?: string
    commits?: { hash: string; message?: string }[]
    images?: string[]
  }
): Promise<KanbanToolResult> {
  const cardId = requireCardId(args.id)
  if (cardId === null) return { text: `Invalid card id: ${args.id} (expected c-xxxxxxxx)` }
  const text = sanitizeKanbanText(args.text, KANBAN_COMMENT_MAX)
  if (text === null) return { text: `Invalid comment text: must be 1–${KANBAN_COMMENT_MAX} characters after trim.` }
  let ctx: BoardContext
  try {
    ctx = await boardContext(env, args.board, args.project)
  } catch (err) {
    return { text: errorText(err) }
  }
  const { copied, failed } = await copyAttachments(ctx.root, env.cwd, args.images)
  const comment = buildComment(env, text, args, copied)
  try {
    await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => ({
      board: applyCardComment(board, { id: cardId, comment }),
      value: true
    }))
    return {
      text: `Comment added to card ${cardId} on board "${ctx.board.name}".${attachmentNote(copied, failed)}`,
      details: { cardId, commentId: comment.id }
    }
  } catch (err) {
    return { text: errorText(err) }
  }
}

export async function kanbanMove(
  env: KanbanToolEnv,
  args: {
    board?: string
    project?: string
    id: string
    column: string
    comment?: string
    sessionName?: string
    role?: string
    commits?: { hash: string; message?: string }[]
  }
): Promise<KanbanToolResult> {
  const cardId = requireCardId(args.id)
  if (cardId === null) return { text: `Invalid card id: ${args.id} (expected c-xxxxxxxx)` }
  let ctx: BoardContext
  try {
    ctx = await boardContext(env, args.board, args.project)
  } catch (err) {
    return { text: errorText(err) }
  }
  const column = findColumn(ctx.board, args.column)
  if (column === null) return { text: `Column not found: "${args.column}". Columns: ${columnNames(ctx.board)}` }
  const commentText = sanitizeKanbanText(args.comment ?? '', KANBAN_COMMENT_MAX)
  if (args.comment !== undefined && args.comment.trim() !== '' && commentText === null) {
    return { text: `Invalid comment text: must be 1–${KANBAN_COMMENT_MAX} characters after trim.` }
  }
  try {
    const moved = await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => {
      let next = applyCardMove(board, { id: cardId, columnId: column.id })
      if (commentText !== null) {
        next = applyCardComment(next, { id: cardId, comment: buildComment(env, commentText, args, []) })
      }
      return { board: next, value: next.cards.find((item) => item.id === cardId)! }
    })
    const columnName = ctx.board.columns.find((item) => item.id === moved?.columnId)?.name ?? moved?.columnId
    return {
      text: `Card ${cardId} "${moved?.title}" moved to column "${columnName}" on board "${ctx.board.name}".` +
        (commentText !== null ? '\nComment added.' : ''),
      details: { cardId, columnId: column.id }
    }
  } catch (err) {
    return { text: errorText(err) }
  }
}

const COLUMN_ACTIONS = ['create', 'rename', 'delete', 'move'] as const

type ColumnAction = (typeof COLUMN_ACTIONS)[number]

export async function kanbanColumn(
  env: KanbanToolEnv,
  args: { board?: string; project?: string; action: string; name: string; newName?: string; afterColumn?: string }
): Promise<KanbanToolResult> {
  if (!COLUMN_ACTIONS.includes(args.action as ColumnAction)) {
    return { text: `Invalid action: "${args.action}" (expected one of: ${COLUMN_ACTIONS.join(', ')})` }
  }
  const action = args.action as ColumnAction
  let ctx: BoardContext
  try {
    ctx = await boardContext(env, args.board, args.project)
  } catch (err) {
    return { text: errorText(err) }
  }
  try {
    let columnId: string
    if (action === 'create') {
      const created = await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => {
        const next = applyColumnCreate(board, args.name)
        return { board: next, value: next.columns[next.columns.length - 1] }
      })
      if (created === null) return { text: 'Failed to create column.' }
      columnId = created.id
    } else {
      const column = findColumn(ctx.board, args.name)
      if (column === null) return { text: `Column not found: "${args.name}". Columns: ${columnNames(ctx.board)}` }
      columnId = column.id
      if (action === 'rename') {
        if (args.newName === undefined || args.newName.trim() === '') return { text: 'newName is required for the rename action.' }
        await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => ({
          board: applyColumnRename(board, { id: columnId, name: args.newName! }),
          value: true
        }))
      } else if (action === 'delete') {
        await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => ({
          board: applyColumnDelete(board, columnId),
          value: true
        }))
      } else {
        let index: number
        if (args.afterColumn !== undefined && args.afterColumn.trim() !== '') {
          const after = findColumn(ctx.board, args.afterColumn)
          if (after === null) return { text: `Column not found: "${args.afterColumn}". Columns: ${columnNames(ctx.board)}` }
          index = ctx.board.columns.findIndex((item) => item.id === after.id) + 1
        } else {
          index = ctx.board.columns.length - 1
        }
        await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => ({
          board: applyColumnMove(board, { id: columnId, index }),
          value: true
        }))
      }
    }
    const updated = await readBoard(ctx.dir, ctx.board.id)
    const board = updated ?? ctx.board
    const lines = board.columns.map((column, i) => `${i + 1}. ${column.name} (${column.id})`)
    const verb = action === 'create' ? 'Created column' : action === 'rename' ? 'Renamed column' : action === 'delete' ? 'Deleted column' : 'Moved column'
    return {
      text: `${verb} "${args.name}" on board "${board.name}".\nColumns:\n${lines.join('\n')}`,
      details: { action, columnId }
    }
  } catch (err) {
    return { text: errorText(err) }
  }
}

export async function kanbanWorkflow(
  env: KanbanToolEnv,
  args: { board?: string; project?: string; column?: string; text?: string }
): Promise<KanbanToolResult> {
  let ctx: BoardContext
  try {
    ctx = await boardContext(env, args.board, args.project)
  } catch (err) {
    return { text: errorText(err) }
  }
  const columnParam = args.column?.trim() ?? ''
  const textParam = args.text?.trim() ?? ''
  if (columnParam === '' && textParam === '') {
    if (ctx.board.workflows.length === 0) {
      return {
        text: `No workflows on board "${ctx.board.name}". Workflows are bound to columns (one per column).`,
        details: { workflows: [] }
      }
    }
    const sections = ctx.board.workflows.map((workflow) => {
      const column = ctx.board.columns.find((item) => item.id === workflow.columnId)
      return `## ${column?.name ?? workflow.columnId} (${workflow.columnId})\n${workflow.text}`
    })
    return {
      text: `Workflows of board "${ctx.board.name}" (one per column):\n${sections.join('\n\n')}`,
      details: { workflows: ctx.board.workflows }
    }
  }
  if (columnParam === '') return { text: 'column is required to read or set a column workflow.' }
  const column = findColumn(ctx.board, columnParam)
  if (column === null) {
    return { text: `Column not found: "${columnParam}". Columns: ${columnNames(ctx.board)}` }
  }
  if (textParam === '') {
    const workflow = ctx.board.workflows.find((item) => item.columnId === column.id)
    if (workflow === undefined) {
      return { text: `No workflow for column "${column.name}" on board "${ctx.board.name}".` }
    }
    return {
      text: `Workflow for column "${column.name}" on board "${ctx.board.name}":\n${workflow.text}`,
      details: { workflow: workflow.text, columnId: column.id }
    }
  }
  const text = sanitizeKanbanText(textParam, KANBAN_WORKFLOW_MAX)
  if (text === null) return { text: `Invalid workflow text: must be 1–${KANBAN_WORKFLOW_MAX} characters after trim.` }
  try {
    await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => ({
      board: applyWorkflowSet(board, column.id, text),
      value: true
    }))
    return {
      text: `Workflow for column "${column.name}" on board "${ctx.board.name}" updated.`,
      details: { updated: true, columnId: column.id }
    }
  } catch (err) {
    return { text: errorText(err) }
  }
}

export type ChecklistAction = 'add' | 'update' | 'remove'

/** Чеклист приёмки карточки: add/update/remove пунктов. Отметить пункт (done) агент не может —
 *  только пользователь в UI; тул принимает карточку с пустым чеклистом — агент предлагает критерии
 *  после уточняющих вопросов. */
export async function kanbanChecklist(
  env: KanbanToolEnv,
  args: { board?: string; project?: string; id: string; action: ChecklistAction; items?: string[]; itemId?: string; text?: string }
): Promise<KanbanToolResult> {
  const cardId = requireCardId(args.id)
  if (cardId === null) return { text: `Invalid card id: ${args.id} (expected c-xxxxxxxx)` }
  let ctx: BoardContext
  try {
    ctx = await boardContext(env, args.board, args.project)
  } catch (err) {
    return { text: errorText(err) }
  }
  const card = ctx.board.cards.find((item) => item.id === cardId)
  if (card === undefined) return { text: `Card not found: ${cardId} on board "${ctx.board.name}".` }
  try {
    if (args.action === 'add') {
      const items = (Array.isArray(args.items) ? args.items : []).filter((item) => typeof item === 'string' && item.trim().length > 0)
      if (items.length === 0) return { text: 'items is required for the add action (one or more item texts).' }
      await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => ({
        board: applyChecklistAdd(board, { cardId, texts: items }),
        value: true
      }))
      const added = await readBoard(ctx.dir, ctx.board.id)
      const checklist = added?.cards.find((item) => item.id === cardId)?.checklist ?? []
      const newIds = checklist.slice(-items.length).map((item) => `${item.text} (${item.id})`)
      return {
        text: `Added ${items.length} checklist item(s) to card ${cardId}:\n${newIds.join('\n')}`,
        details: { cardId, added: items.length }
      }
    }
    const itemId = args.itemId?.trim() ?? ''
    if (!isValidKanbanId(itemId, 'k')) return { text: `Invalid checklist item id: ${args.itemId ?? ''} (expected k-xxxxxxxx)` }
    if (args.action === 'update') {
      const text = sanitizeKanbanText(args.text ?? '', KANBAN_CHECKLIST_ITEM_MAX)
      if (text === null) return { text: `text is required for the update action (1–${KANBAN_CHECKLIST_ITEM_MAX} characters after trim).` }
      await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => ({
        board: applyChecklistUpdate(board, { cardId, itemId, text }),
        value: true
      }))
      return { text: `Checklist item ${itemId} updated on card ${cardId}.`, details: { cardId, itemId } }
    }
    await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => ({
      board: applyChecklistRemove(board, { cardId, itemId }),
      value: true
    }))
    return { text: `Checklist item ${itemId} removed from card ${cardId}.`, details: { cardId, itemId } }
  } catch (err) {
    return { text: errorText(err) }
  }
}

export type BlocksAction = 'add' | 'remove'

function sameRootCompare(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Blocks-лист карточки: задачи, которые нельзя начинать, пока эта карточка не готова.
 *  Цели резолвятся по одной: та же доска / другая доска того же корня / чужой проект;
 *  запись без project — тот же канбан-корень, boardId — только когда доска цели ≠ доски источника. */
export async function kanbanBlocks(
  env: KanbanToolEnv,
  args: {
    board?: string
    project?: string
    id: string
    action: BlocksAction
    targets?: { cardId: string; board?: string; project?: string }[]
    itemId?: string
  }
): Promise<KanbanToolResult> {
  const cardId = requireCardId(args.id)
  if (cardId === null) return { text: `Invalid card id: ${args.id} (expected c-xxxxxxxx)` }
  let ctx: BoardContext
  try {
    ctx = await boardContext(env, args.board, args.project)
  } catch (err) {
    return { text: errorText(err) }
  }
  const card = ctx.board.cards.find((item) => item.id === cardId)
  if (card === undefined) return { text: `Card not found: ${cardId} on board "${ctx.board.name}".` }
  try {
    if (args.action === 'add') {
      const targets = (Array.isArray(args.targets) ? args.targets : []).filter(
        (item) => item !== null && typeof item === 'object' && typeof item.cardId === 'string' && item.cardId.trim().length > 0
      )
      if (targets.length === 0) return { text: 'targets is required for the add action (one or more { cardId, board?, project? }).' }
      const at = new Date().toISOString()
      const entries: KanbanBlockRef[] = []
      for (const target of targets) {
        const targetCardId = requireCardId(target.cardId.trim())
        if (targetCardId === null) return { text: `Invalid target card id: ${target.cardId} (expected c-xxxxxxxx)` }
        const boardParam = target.board?.trim() ?? ''
        const projectParam = target.project?.trim() ?? ''
        let targetCtx: BoardContext
        if (projectParam === '') {
          targetCtx =
            boardParam === ''
              ? ctx
              : { root: ctx.root, dir: ctx.dir, board: await findBoard(ctx.root, boardParam) }
        } else {
          targetCtx = await boardContext(env, boardParam === '' ? undefined : boardParam, projectParam)
        }
        const targetCard = targetCtx.board.cards.find((item) => item.id === targetCardId)
        if (targetCard === undefined) {
          return {
            text: `Target card not found: ${targetCardId} (board "${targetCtx.board.name}", project "${targetCtx.root}")`
          }
        }
        const entry: KanbanBlockRef = {
          id: newKanbanId('x'),
          cardId: targetCardId,
          title: targetCard.title.slice(0, 300),
          at
        }
        if (projectParam !== '' && !sameRootCompare(ctx.root, targetCtx.root)) {
          entry.project = await projectCwd(env.cwd, projectParam)
        }
        if (targetCtx.board.id !== ctx.board.id) entry.boardId = targetCtx.board.id
        entries.push(entry)
      }
      const before = new Set((card.blocks ?? []).map(kanbanBlockKey))
      await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => ({
        board: applyBlocksAdd(board, { cardId, entries }),
        value: true
      }))
      const updated = await readBoard(ctx.dir, ctx.board.id)
      const blocks = updated?.cards.find((item) => item.id === cardId)?.blocks ?? []
      const added = blocks.filter((item) => !before.has(kanbanBlockKey(item)))
      if (added.length === 0) {
        return { text: `No new blocks; all targets already blocked by card ${cardId}.`, details: { cardId, added: 0 } }
      }
      for (const entry of added) {
        if (entry.boardId === undefined && entry.project === undefined) continue
        const targetRoot = entry.project !== undefined ? await resolveKanbanRoot(entry.project) : ctx.root
        const targetDir = entry.project !== undefined ? boardsDir(targetRoot) : ctx.dir
        const targetBoardId = entry.boardId ?? ctx.board.id
        const reverse: KanbanBlockRef = {
          id: entry.id,
          cardId,
          boardId: ctx.board.id,
          title: card.title,
          at: entry.at
        }
        if (!sameRootCompare(ctx.root, targetRoot)) reverse.project = ctx.root
        await casMutate(createFsStore(targetDir), targetBoardId, (board) => ({
          board: applyBlockedByAdd(board, entry.cardId, [reverse]),
          value: true
        }))
      }
      return {
        text: `Added ${added.length} block(s) to card ${cardId}:\n${added.map((item) => `${item.title} (${item.id})`).join('\n')}`,
        details: { cardId, added: added.length }
      }
    }
    const itemId = args.itemId?.trim() ?? ''
    if (!isValidKanbanId(itemId, 'x')) return { text: `Invalid block id: ${args.itemId ?? ''} (expected x-xxxxxxxx)` }
    const removed = (card.blocks ?? []).find((item) => item.id === itemId)
    await casMutate(createFsStore(ctx.dir), ctx.board.id, (board) => ({
      board: applyBlocksRemove(board, { cardId, itemId }),
      value: true
    }))
    if (removed !== undefined && (removed.boardId !== undefined || removed.project !== undefined)) {
      const targetRoot = removed.project !== undefined ? await resolveKanbanRoot(removed.project) : ctx.root
      const targetDir = removed.project !== undefined ? boardsDir(targetRoot) : ctx.dir
      const targetBoardId = removed.boardId ?? ctx.board.id
      const targetBoard = await readBoard(targetDir, targetBoardId)
      if (targetBoard !== null && targetBoard.cards.some((item) => item.id === removed.cardId)) {
        await casMutate(createFsStore(targetDir), targetBoardId, (board) => ({
          board: applyBlockedByRemove(board, removed.cardId, removed.id),
          value: true
        }))
      }
    }
    return { text: `Block ${itemId} removed from card ${cardId}.`, details: { cardId, itemId } }
  } catch (err) {
    return { text: errorText(err) }
  }
}
