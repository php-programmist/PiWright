/// <reference types="node" />
import { execSync } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { applyCardCreate, casMutate, createDefaultBoard, KanbanConflictError, type KanbanBoardStore } from '../../resources/kanban/lib/core'
import { createFsStore, findBoard, readBoard, boardsDir } from '../../resources/kanban/lib/store'
import {
  kanbanChecklist,
  kanbanColumn,
  kanbanComment,
  kanbanCreateCard,
  kanbanGetCard,
  kanbanListCards,
  kanbanMove,
  kanbanPickTask,
  kanbanSearch,
  kanbanUpdateCard,
  kanbanWorkflow,
  type KanbanToolEnv
} from '../../resources/kanban/lib/tools'

const dirs: string[] = []

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function env(dir: string, session?: { id: string; name?: string }): KanbanToolEnv {
  return { cwd: dir, session }
}

async function cardIdByTitle(dir: string, title: string): Promise<string> {
  const root = dir
  const board = await findBoard(root)
  const card = board.cards.find((item) => item.title === title)
  expect(card).toBeDefined()
  return card!.id
}

describe('kanban_pick_task', () => {
  it('returns a message when there are no cards', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    const result = await kanbanPickTask(env(dir), { column: 'Todo' })
    expect(result.text).toContain('No cards to pick in column "Todo"')
    expect(result.details).toEqual({ picked: false })
  })

  it('reads the first card of the explicit column without moving it, no Backlog fallback', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Backlog task', column: 'Backlog' })
    await kanbanCreateCard(env(dir), { title: 'Todo task', column: 'Todo' })
    const first = await kanbanPickTask(env(dir), { column: 'Todo' })
    expect(first.text).toContain('Todo task')
    expect(first.text).toContain('column "Todo"')
    expect(first.text).toContain('The card is not moved')
    expect(first.text).toContain('Workflow for column "Todo":')
    expect(first.details).toMatchObject({ picked: true, title: 'Todo task', columnId: (await findBoard(dir)).columns.find((c) => c.name === 'Todo')!.id })
    const board = await findBoard(dir)
    expect(board.cards.find((c) => c.title === 'Todo task')!.columnId).toBe(board.columns.find((c) => c.name === 'Todo')!.id)
    const again = await kanbanPickTask(env(dir), { column: 'Todo' })
    expect(again.text).toContain('Todo task')
    const second = await kanbanPickTask(env(dir), { column: 'Backlog' })
    expect(second.text).toContain('Backlog task')
    expect(second.text).not.toContain('Workflow for column')
    const unknown = await kanbanPickTask(env(dir), { column: 'Nope' })
    expect(unknown.text).toContain('Column not found: "Nope"')
  })

  it('picks an exact card by id from any column', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'First', column: 'Backlog' })
    await kanbanCreateCard(env(dir), { title: 'Second', column: 'Todo' })
    const secondId = await cardIdByTitle(dir, 'Second')
    const result = await kanbanPickTask(env(dir), { id: secondId })
    expect(result.text).toContain('Second')
    expect(result.text).toContain('column "Todo"')
    expect(result.text).toContain('Workflow for column "Todo":')
    expect(result.details).toMatchObject({ picked: true, cardId: secondId })
  })

  it('validates id format, missing card and column mismatch', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Solo', column: 'Todo' })
    const id = await cardIdByTitle(dir, 'Solo')
    const badId = await kanbanPickTask(env(dir), { id: 'nope' })
    expect(badId.text).toContain('Invalid card id: nope')
    const missing = await kanbanPickTask(env(dir), { id: 'c-00000000' })
    expect(missing.text).toContain('Card not found: c-00000000')
    const mismatch = await kanbanPickTask(env(dir), { id, column: 'Backlog' })
    expect(mismatch.text).toContain('is in column "Todo", not "Backlog"')
    const match = await kanbanPickTask(env(dir), { id, column: 'Todo' })
    expect(match.text).toContain('Solo')
  })

  it('links the session once and does not move the card', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: '  Line\nbreak   task  ', column: 'Todo' })
    const session = { id: 'sess-1', name: 'old' }
    const result = await kanbanPickTask(env(dir, session), { column: 'Todo' })
    expect(result.text).toContain('Session renamed to "Line break task"')
    expect(result.text).toContain('Session-link comment added')
    expect(result.text).toContain('The card is not moved')
    expect(result.details).toMatchObject({ picked: true, sessionName: 'Line break task' })
    const board = await findBoard(dir)
    const card = board.cards.find((item) => item.title === 'Line\nbreak   task')!
    expect(card.columnId).toBe(board.columns.find((item) => item.name === 'Todo')!.id)
    expect(card.comments).toHaveLength(1)
    expect(card.comments[0].text).toBe('Session linked.')
    expect(card.comments[0].session).toEqual({ id: 'sess-1', title: 'Line break task' })
    const again = await kanbanPickTask(env(dir, session), { column: 'Todo' })
    expect(again.text).toContain('no duplicate link added')
    const reread = await findBoard(dir)
    expect(reread.cards.find((item) => item.id === card.id)!.comments).toHaveLength(1)
  })

  it('skips the session link when the pick has no session', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Plain', column: 'Todo' })
    const result = await kanbanPickTask(env(dir), { column: 'Todo' })
    expect(result.text).toContain('No session id')
    expect(result.details).not.toHaveProperty('sessionName')
    const board = await findBoard(dir)
    expect(board.cards.find((item) => item.title === 'Plain')!.comments).toHaveLength(0)
  })

  it('requires column or id', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    const result = await kanbanPickTask(env(dir), {})
    expect(result.text).toContain('Specify a column or a card id')
  })

  it('fails with a clear message for an unknown board', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    const result = await kanbanPickTask(env(dir), { board: 'b-00000000', column: 'Todo' })
    expect(result.text).toContain('Board not found: b-00000000')
  })

  it('returns card images of the picked card as inline blocks', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    const imagePath = join(dir, 'shot.png')
    writeFileSync(imagePath, 'png-bytes', 'utf8')
    await kanbanCreateCard(env(dir), { title: 'Task with card image' })
    const id = await cardIdByTitle(dir, 'Task with card image')
    const attachmentsDir = join(dir, '.piwright', 'kanban', 'attachments')
    mkdirSync(attachmentsDir, { recursive: true })
    copyFileSync(imagePath, join(attachmentsDir, 'shot.png'))
    const board = await findBoard(dir)
    const boardFile = join(dir, '.piwright', 'kanban', `${board.id}.json`)
    const raw = JSON.parse(readFileSync(boardFile, 'utf8'))
    raw.cards.find((c: { id: string }) => c.id === id).images = ['attachments/shot.png']
    writeFileSync(boardFile, JSON.stringify(raw))
    const result = await kanbanPickTask(env(dir), { column: 'Backlog' })
    expect(result.text).toContain('study them before starting work')
    expect(result.text).toContain('attachments/shot.png')
    expect(result.text).toContain(join(dir, '.piwright', 'kanban', 'attachments', 'shot.png'))
    expect(result.images).toHaveLength(1)
    expect(result.images![0].mimeType).toBe('image/png')
  })

  it('returns comments with inline images of the picked card', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    const imagePath = join(dir, 'shot.png')
    writeFileSync(imagePath, 'png-bytes', 'utf8')
    await kanbanCreateCard(env(dir), { title: 'Task with shots', description: 'Look at screens' })
    const id = await cardIdByTitle(dir, 'Task with shots')
    await kanbanComment(env(dir), { id, text: 'Screenshot attached', images: [imagePath] })
    const result = await kanbanPickTask(env(dir), { column: 'Backlog' })
    expect(result.text).toContain('Task with shots')
    expect(result.text).toContain('Comments (1):')
    expect(result.text).toContain('Screenshot attached')
    expect(result.text).toContain('images: attachments/shot.png')
    expect(result.images).toHaveLength(1)
    expect(result.images![0].mimeType).toBe('image/png')
    expect(result.images![0].data).toBe(Buffer.from('png-bytes', 'utf8').toString('base64'))
  })
})

describe('kanban_list_cards', () => {
  it('renders all columns and a single column with limit', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    for (let i = 1; i <= 3; i += 1) await kanbanCreateCard(env(dir), { title: `Task ${i}`, column: 'Todo' })
    const all = await kanbanListCards(env(dir), {})
    expect(all.text).toContain('Board "Default"')
    expect(all.text).toContain('## Todo (3)')
    expect(all.text).toContain('## Review (0)')
    const single = await kanbanListCards(env(dir), { column: 'todo', limit: 2 })
    expect(single.text).toContain('column "Todo" (2)')
    expect(single.text).toContain('Task 1')
    expect(single.text).not.toContain('Task 3')
    const missing = await kanbanListCards(env(dir), { column: 'Nope' })
    expect(missing.text).toContain('Column not found: "Nope"')
    expect(missing.text).toContain('Backlog, Todo')
  })
})

describe('kanban_search', () => {
  it('ranks title matches above description matches', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Fix login bug', description: 'session cookie expired' })
    await kanbanCreateCard(env(dir), { title: 'Add dark theme', description: 'login page colors' })
    const result = await kanbanSearch(env(dir), { query: 'login' })
    expect(result.details).toMatchObject({ count: 2 })
    const lines = result.text.split('\n').filter((line) => line.startsWith('- c-'))
    expect(lines[0]).toContain('Fix login bug')
    const none = await kanbanSearch(env(dir), { query: 'nonexistent' })
    expect(none.details).toMatchObject({ count: 0 })
  })
})

describe('kanban_get_card', () => {
  it('renders description and comments, unknown id fails', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Task', description: 'Do the thing' })
    const id = await cardIdByTitle(dir, 'Task')
    await kanbanComment(env(dir), { id, text: 'Started work' })
    const result = await kanbanGetCard(env(dir), { id })
    expect(result.text).toContain(`c-${id.slice(2)} "Task"`)
    expect(result.text).toContain('Do the thing')
    expect(result.text).toContain('[agent')
    expect(result.text).toContain('Started work')
    const missing = await kanbanGetCard(env(dir), { id: 'c-00000000' })
    expect(missing.text).toContain('Card not found: c-00000000')
    const bad = await kanbanGetCard(env(dir), { id: 'nope' })
    expect(bad.text).toContain('Invalid card id')
  })

  it('returns card and comment images as inline blocks, notes missing files', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    const imagePath = join(dir, 'pic.png')
    writeFileSync(imagePath, 'png-bytes', 'utf8')
    const gonePath = join(dir, 'gone.png')
    writeFileSync(gonePath, 'gone-bytes', 'utf8')
    await kanbanCreateCard(env(dir), { title: 'Task' })
    const id = await cardIdByTitle(dir, 'Task')
    await kanbanComment(env(dir), { id, text: 'with picture', images: [imagePath, gonePath] })
    rmSync(join(dir, '.piwright', 'kanban', 'attachments', 'gone.png'))
    const result = await kanbanGetCard(env(dir), { id })
    expect(result.text).toContain('with picture')
    expect(result.text).toContain('images: attachments/pic.png')
    expect(result.text).toContain('attachments/gone.png')
    expect(result.text).toContain('file not readable')
    expect(result.images).toHaveLength(1)
    expect(result.images![0].mimeType).toBe('image/png')
  })
})

function writeNamedBoard(dir: string, name: string): string {
  const board = createDefaultBoard(name)
  const kanban = join(dir, '.piwright', 'kanban')
  mkdirSync(kanban, { recursive: true })
  writeFileSync(join(kanban, `${board.id}.json`), JSON.stringify(board), 'utf8')
  return board.id
}

describe('kanban_create_card', () => {
  it('creates in Backlog by default and in a named column', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    const first = await kanbanCreateCard(env(dir), { title: 'Default place' })
    expect(first.text).toContain('in column "Backlog"')
    expect(first.details).toBeDefined()
    const second = await kanbanCreateCard(env(dir), { title: 'Planned', column: 'Todo' })
    expect(second.text).toContain('in column "Todo"')
    const badColumn = await kanbanCreateCard(env(dir), { title: 'X', column: 'Nope' })
    expect(badColumn.text).toContain('Column not found')
    const badTitle = await kanbanCreateCard(env(dir), { title: '   ' })
    expect(badTitle.text).toContain('Invalid card title')
  })

  it('writes into another project folder, a relative path, or that repo git root', async () => {
    const home = tmpDir('piwright-kanban-tool-')
    const foreign = tmpDir('piwright-kanban-tool-')
    const created = await kanbanCreateCard(env(home), { title: 'Foreign', project: foreign })
    expect(created.text).toContain('on board "Default"')
    expect((await findBoard(foreign)).cards.map((card) => card.title)).toEqual(['Foreign'])
    expect(existsSync(join(home, '.piwright'))).toBe(false)

    const nested = join(home, 'other')
    mkdirSync(nested)
    await kanbanCreateCard(env(home), { title: 'Relative', project: 'other' })
    expect((await findBoard(nested)).cards.map((card) => card.title)).toEqual(['Relative'])
    expect(existsSync(join(home, '.piwright'))).toBe(false)

    const repo = tmpDir('piwright-kanban-tool-')
    execSync('git init', { cwd: repo, stdio: 'ignore' })
    const sub = join(repo, 'pkg')
    mkdirSync(sub)
    await kanbanCreateCard(env(home), { title: 'InRepo', project: sub })
    expect((await findBoard(repo)).cards.map((card) => card.title)).toEqual(['InRepo'])
    expect(existsSync(join(sub, '.piwright'))).toBe(false)
    expect(existsSync(join(home, '.piwright'))).toBe(false)
  })

  it('uses the first board by name in the other project and reports unknown boards', async () => {
    const home = tmpDir('piwright-kanban-tool-')
    const foreign = tmpDir('piwright-kanban-tool-')
    const zulu = writeNamedBoard(foreign, 'Zulu')
    const alpha = writeNamedBoard(foreign, 'Alpha')
    const first = await kanbanCreateCard(env(home), { title: 'On first', project: foreign })
    expect(first.text).toContain('on board "Alpha"')
    const named = await kanbanCreateCard(env(home), { title: 'On zulu', project: foreign, board: 'zulu' })
    expect(named.text).toContain('on board "Zulu"')
    const miss = await kanbanCreateCard(env(home), { title: 'Missing board', project: foreign, board: 'Nope' })
    expect(miss.text).toContain('Board not found: Nope')
    expect(miss.text).toContain(alpha)
    expect(miss.text).toContain(zulu)
    const board = await findBoard(foreign, 'Alpha')
    expect(board.cards.map((card) => card.title)).toEqual(['On first'])
    expect((await findBoard(foreign, 'Zulu')).cards.map((card) => card.title)).toEqual(['On zulu'])
  })

  it('rejects a missing or non-directory project folder and treats a blank project as current', async () => {
    const home = tmpDir('piwright-kanban-tool-')
    const missing = await kanbanCreateCard(env(home), { title: 'Nope', project: join(home, 'no-such') })
    expect(missing.text).toContain(`Project folder not found: ${join(home, 'no-such')}`)
    const file = join(home, 'notes.txt')
    writeFileSync(file, 'x', 'utf8')
    const notDir = await kanbanCreateCard(env(home), { title: 'Nope', project: file })
    expect(notDir.text).toContain(`Project folder is not a directory: ${file}`)
    expect(existsSync(join(home, '.piwright'))).toBe(false)
    const blank = await kanbanCreateCard(env(home), { title: 'Local', project: '   ' })
    expect(blank.text).toContain('on board "Default"')
    expect((await findBoard(home)).cards.map((card) => card.title)).toEqual(['Local'])
  })
})

describe('kanban tools in another project', () => {
  it('does not create a board when a non-create tool targets an empty project', async () => {
    const home = tmpDir('piwright-kanban-tool-')
    const empty = tmpDir('piwright-kanban-tool-')
    const listed = await kanbanListCards(env(home), { project: empty })
    expect(listed.text).toContain('No kanban boards in this project')
    const picked = await kanbanPickTask(env(home), { project: empty, column: 'Todo' })
    expect(picked.text).toContain('No kanban boards in this project')
    expect(existsSync(join(empty, '.piwright'))).toBe(false)
    expect(existsSync(join(home, '.piwright'))).toBe(false)
  })

  it('reads and writes the named board in another project', async () => {
    const home = tmpDir('piwright-kanban-tool-')
    const foreign = tmpDir('piwright-kanban-tool-')
    const zulu = writeNamedBoard(foreign, 'Zulu')
    const alpha = writeNamedBoard(foreign, 'Alpha')
    const listed = await kanbanListCards(env(home), { project: foreign })
    expect(listed.text).toContain('Board "Alpha"')
    await kanbanCreateCard(env(home), { title: 'Monitor', project: foreign, board: 'Alpha' })
    const id = (await findBoard(foreign, alpha)).cards[0].id
    const got = await kanbanGetCard(env(home), { id, project: foreign, board: 'Alpha' })
    expect(got.text).toContain('Monitor')
    const found = await kanbanSearch(env(home), { project: foreign, board: 'Alpha', query: 'Monitor' })
    expect(found.text).toContain('Monitor')
    const task = await kanbanPickTask(env(home), { project: foreign, id })
    expect(task.text).toContain('Monitor')
    const updated = await kanbanUpdateCard(env(home), { id, project: foreign, board: 'Alpha', title: 'Monitor 2' })
    expect(updated.text).toContain('Updated card')
    const noted = await kanbanComment(env(home), { id, project: foreign, board: 'Alpha', text: 'note' })
    expect(noted.text).toContain('Comment added')
    const checked = await kanbanChecklist(env(home), {
      id,
      project: foreign,
      board: 'Alpha',
      action: 'add',
      items: ['hint']
    })
    expect(checked.text).toContain('Added 1 checklist item')
    const moved = await kanbanMove(env(home), { id, project: foreign, board: 'Alpha', column: 'Todo' })
    expect(moved.text).toContain('Todo')
    const column = await kanbanColumn(env(home), { project: foreign, board: 'Alpha', action: 'create', name: 'Extra' })
    expect(column.text).toContain('Extra')
    const workflow = await kanbanWorkflow(env(home), { project: foreign, board: 'Alpha' })
    expect(workflow.text).toContain('Workflows of board "Alpha"')
    const miss = await kanbanChecklist(env(home), {
      id,
      project: foreign,
      board: 'webapp kanban',
      action: 'add',
      items: ['x']
    })
    expect(miss.text).toContain('Board not found: webapp kanban')
    expect(miss.text).toContain(`Alpha (${alpha})`)
    expect(miss.text).toContain(`Zulu (${zulu})`)
    expect(existsSync(join(home, '.piwright'))).toBe(false)
    const board = await findBoard(foreign, alpha)
    expect(board.cards[0].title).toBe('Monitor 2')
    expect(board.cards[0].columnId).toBe(board.columns.find((item) => item.name === 'Todo')!.id)
    expect(board.columns.some((item) => item.name === 'Extra')).toBe(true)
  })
})

describe('kanban_update_card', () => {
  it('updates title and description, persists to disk', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Old title' })
    const id = await cardIdByTitle(dir, 'Old title')
    const result = await kanbanUpdateCard(env(dir), { id, title: 'New title', description: 'Updated' })
    expect(result.text).toContain('Updated card')
    const board = await findBoard(dir)
    const card = board.cards.find((item) => item.id === id)!
    expect(card.title).toBe('New title')
    expect(card.description).toBe('Updated')
    const badTitle = await kanbanUpdateCard(env(dir), { id, title: '   ' })
    expect(badTitle.text).toContain('Invalid card title')
  })
})

describe('kanban_comment', () => {
  it('adds an agent comment with session ref, commits and copied images', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    const imagePath = join(dir, 'shot.png')
    writeFileSync(imagePath, 'png-bytes', 'utf8')
    await kanbanCreateCard(env(dir), { title: 'Task' })
    const id = await cardIdByTitle(dir, 'Task')
    const result = await kanbanComment(env(dir, { id: 'sess-1' }), {
      id,
      text: 'Done, see commits',
      sessionName: 'my-session',
      role: 'QA',
      commits: [{ hash: 'abc1234', message: 'fix' }, { hash: '  ', message: 'dropped' }],
      images: [imagePath, join(dir, 'missing.png')]
    })
    expect(result.text).toContain('Comment added to card')
    expect(result.text).toContain('Attached: attachments/shot.png')
    expect(result.text).toContain('Failed to attach')
    const board = await findBoard(dir)
    const card = board.cards.find((item) => item.id === id)!
    expect(card.comments).toHaveLength(1)
    const comment = card.comments[0]
    expect(comment.author).toBe('agent')
    expect(comment.role).toBe('QA')
    expect(comment.session).toEqual({ id: 'sess-1', title: 'my-session' })
    expect(comment.commits).toEqual([{ hash: 'abc1234', message: 'fix' }])
    expect(comment.images).toEqual(['attachments/shot.png'])
    expect(card.sessions).toEqual([{ id: 'sess-1', title: 'my-session', at: comment.at }])
    expect(card.commits).toEqual([{ hash: 'abc1234', message: 'fix', at: comment.at }])
    const bad = await kanbanComment(env(dir), { id, text: '   ' })
    expect(bad.text).toContain('Invalid comment text')
  })

  it('falls back to the current session name', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Task' })
    const id = await cardIdByTitle(dir, 'Task')
    await kanbanComment(env(dir, { id: 'sess-9', name: 'auto name' }), { id, text: 'note' })
    const board = await findBoard(dir)
    expect(board.cards[0].comments[0].session).toEqual({ id: 'sess-9', title: 'auto name' })
  })

  it('defaults the role to developer and shows it in the readback', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Task' })
    const id = await cardIdByTitle(dir, 'Task')
    await kanbanComment(env(dir), { id, text: 'note' })
    const board = await findBoard(dir)
    expect(board.cards[0].comments[0].role).toBe('developer')
    const read = await kanbanGetCard(env(dir), { id })
    expect(read.text).toContain('[agent/developer ')
  })
})

describe('kanban_move', () => {
  it('moves the card and adds a comment atomically', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Task' })
    const id = await cardIdByTitle(dir, 'Task')
    const result = await kanbanMove(env(dir), { id, column: 'Review', comment: 'ready for review' })
    expect(result.text).toContain('moved to column "Review"')
    expect(result.text).toContain('Comment added.')
    const board = await findBoard(dir)
    const card = board.cards.find((item) => item.id === id)!
    expect(card.columnId).toBe(board.columns.find((column) => column.name === 'Review')!.id)
    expect(card.comments.map((comment) => comment.text)).toEqual(['ready for review'])
    expect(card.comments[0].role).toBe('developer')
    const missing = await kanbanMove(env(dir), { id, column: 'Nope' })
    expect(missing.text).toContain('Column not found')
  })
})

describe('kanban_column', () => {
  it('creates, renames, moves and deletes a column', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    const created = await kanbanColumn(env(dir), { action: 'create', name: 'Blocked' })
    expect(created.text).toContain('Created column "Blocked"')
    expect(created.details).toMatchObject({ action: 'create' })
    expect(created.text).toContain('6. Blocked')

    const renamed = await kanbanColumn(env(dir), { action: 'rename', name: 'Blocked', newName: 'Paused' })
    expect(renamed.text).toContain('Renamed column "Blocked"')
    expect(renamed.text).toContain('Paused')

    const moved = await kanbanColumn(env(dir), { action: 'move', name: 'Paused', afterColumn: 'Backlog' })
    expect(moved.text).toContain('Moved column "Paused"')
    expect(moved.text).toMatch(/1\. Backlog[\s\S]*2\. Paused/)

    await kanbanCreateCard(env(dir), { title: 'Doomed', column: 'Paused' })
    const deleted = await kanbanColumn(env(dir), { action: 'delete', name: 'Paused' })
    expect(deleted.text).toContain('Deleted column "Paused"')
    const board = await findBoard(dir)
    expect(board.columns.map((column) => column.name)).not.toContain('Paused')
    const card = board.cards.find((item) => item.title === 'Doomed')!
    expect(card.columnId).toBe(board.columns.find((column) => column.name === 'Backlog')!.id)
  })

  it('validates action, missing newName, unknown columns and last column', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    const badAction = await kanbanColumn(env(dir), { action: 'purge', name: 'Todo' })
    expect(badAction.text).toContain('Invalid action: "purge"')
    const badRename = await kanbanColumn(env(dir), { action: 'rename', name: 'Todo' })
    expect(badRename.text).toContain('newName is required')
    const badColumn = await kanbanColumn(env(dir), { action: 'rename', name: 'Nope', newName: 'X' })
    expect(badColumn.text).toContain('Column not found: "Nope"')
    const badAfter = await kanbanColumn(env(dir), { action: 'move', name: 'Todo', afterColumn: 'Nope' })
    expect(badAfter.text).toContain('Column not found: "Nope"')
    const last = await kanbanColumn(env(dir), { action: 'delete', name: 'Done' })
    expect(last.text).not.toBe('')
    for (const name of ['Backlog', 'Todo', 'In Progress', 'Review', 'Done']) {
      await kanbanColumn(env(dir), { action: 'delete', name })
    }
    const board = await findBoard(dir)
    expect(board.columns).toHaveLength(1)
    const lastDeleted = await kanbanColumn(env(dir), { action: 'delete', name: board.columns[0].name })
    expect(lastDeleted.text).toContain('Cannot delete the last column')
  })
})

describe('kanban_workflow', () => {
  it('lists all workflows with their columns, reads and sets one by column', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    const board = await findBoard(dir)
    const todoId = board.columns.find((c) => c.name === 'Todo')!.id
    const before = await kanbanWorkflow(env(dir), {})
    expect(before.text).toContain('Workflows of board "Default"')
    expect(before.text).toContain('## Todo')
    expect(before.text).toContain('kanban_move to Review')

    const byColumn = await kanbanWorkflow(env(dir), { column: 'Todo' })
    expect(byColumn.text).toContain('Workflow for column "Todo"')
    expect(byColumn.details).toMatchObject({ workflow: (before.details as { workflows: { text: string }[] }).workflows[0].text })

    const updated = await kanbanWorkflow(env(dir), { column: 'Review', text: 'Custom workflow: do things slowly.' })
    expect(updated.text).toContain('Workflow for column "Review"')
    expect(updated.text).toContain('updated')
    const after = await kanbanWorkflow(env(dir), { column: todoId })
    expect(after.text).toContain('kanban_move to Review')
    const review = await kanbanWorkflow(env(dir), { column: 'Review' })
    expect(review.text).toContain('Custom workflow: do things slowly.')

    const noWorkflow = await kanbanWorkflow(env(dir), { column: 'Backlog' })
    expect(noWorkflow.text).toContain('No workflow for column "Backlog"')
    const noColumn = await kanbanWorkflow(env(dir), { text: 'X' })
    expect(noColumn.text).toContain('column is required')
    const unknown = await kanbanWorkflow(env(dir), { column: 'Nope' })
    expect(unknown.text).toContain('Column not found: "Nope"')
  })
})

describe('createFsStore CAS', () => {
  it('rejects a stale write and accepts a matching one', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Task' })
    const root = dir
    const boardId = (await findBoard(root)).id
    const store: KanbanBoardStore = createFsStore(boardsDir(root))
    const board = (await store.read(boardId))!
    await expect(store.write({ ...board, rev: board.rev + 10 })).rejects.toThrow(KanbanConflictError)
    await store.write({ ...board, rev: board.rev + 1 })
    expect((await readBoard(boardsDir(root), boardId))!.rev).toBe(board.rev + 1)
  })

  it('parallel casMutate from two stores: no lost updates, no lock/tmp leftovers', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Seed' })
    const root = dir
    const boardId = (await findBoard(root)).id
    const baseRev = (await readBoard(boardsDir(root), boardId))!.rev
    const storeA = createFsStore(boardsDir(root))
    const storeB = createFsStore(boardsDir(root))
    const results = await Promise.all([
      ...Array.from({ length: 6 }, (_, i) =>
        casMutate(storeA, boardId, (board) => ({
          board: applyCardCreate(board, { title: `A${i}` }),
          value: true
        }))
      ),
      ...Array.from({ length: 6 }, (_, i) =>
        casMutate(storeB, boardId, (board) => ({
          board: applyCardCreate(board, { title: `B${i}` }),
          value: true
        }))
      )
    ])
    expect(results.every((r) => r === true)).toBe(true)
    const final = (await readBoard(boardsDir(root), boardId))!
    expect(final.rev).toBe(baseRev + 12)
    for (let i = 0; i < 6; i += 1) {
      expect(final.cards.some((c) => c.title === `A${i}`)).toBe(true)
      expect(final.cards.some((c) => c.title === `B${i}`)).toBe(true)
    }
    const names = await readdir(boardsDir(root))
    expect(names.some((n) => n.endsWith('.tmp'))).toBe(false)
    expect(names.some((n) => n.endsWith('.lock'))).toBe(false)
  }, 30_000)
})

describe('findBoard', () => {
  it('resolves by id, by name (case-insensitive) and falls back to default', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    const created = await kanbanCreateCard(env(dir), { title: 'Task' })
    void created
    const board = await findBoard(dir)
    expect((await findBoard(dir, board.id)).id).toBe(board.id)
    expect((await findBoard(dir, 'default')).id).toBe(board.id)
    expect((await findBoard(dir, undefined)).id).toBe(board.id)
    await expect(findBoard(dir, 'b-00000000')).rejects.toThrow(/Board not found: b-00000000/)
  })

  it('throws with existing board names for an unknown name', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Task' })
    const board = await findBoard(dir)
    await expect(findBoard(dir, 'Missing')).rejects.toThrow(
      `Board not found: Missing (existing: Default (${board.id}))`
    )
    await expect(findBoard(dir, 'b-00000000')).rejects.toThrow(`Default (${board.id})`)
  })

  it('leaves the kanban state settings.json untouched', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Task' })
    const stateFile = join(boardsDir(dir), 'settings.json')
    writeFileSync(stateFile, JSON.stringify({ version: 1, kanbanCardAttention: { sessions: [], dismissed: [] } }), 'utf8')
    const board = await findBoard(dir)
    expect(board.cards).toHaveLength(1)
    expect(existsSync(stateFile)).toBe(true)
    expect((await readdir(boardsDir(dir))).filter((name) => name.includes('.corrupt-'))).toEqual([])
  })
})

describe('kanban_checklist', () => {
  it('add appends items and pick/get readback shows them with ids', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Checklist task' })
    const id = await cardIdByTitle(dir, 'Checklist task')
    const added = await kanbanChecklist(env(dir), { id, action: 'add', items: ['Build is green', 'Tests pass'] })
    expect(added.text).toContain('Added 2 checklist item(s)')
    expect(added.text).toMatch(/Build is green \(k-[0-9a-f]{8}\)/)
    const picked = await kanbanPickTask(env(dir), { id })
    expect(picked.text).toContain('Checklist (0/2 done)')
    expect(picked.text).toContain('- [ ] Build is green')
    expect(picked.text).toContain('- [ ] Tests pass')
    const got = await kanbanGetCard(env(dir), { id })
    expect(got.text).toContain('Checklist (0/2 done)')
  })

  it('update changes text, remove deletes the item', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Checklist edit' })
    const id = await cardIdByTitle(dir, 'Checklist edit')
    await kanbanChecklist(env(dir), { id, action: 'add', items: ['old text'] })
    const itemId = (await findBoard(dir)).cards.find((c) => c.id === id)!.checklist![0].id
    const updated = await kanbanChecklist(env(dir), { id, action: 'update', itemId, text: 'new text' })
    expect(updated.text).toContain(`Checklist item ${itemId} updated`)
    const got = await kanbanGetCard(env(dir), { id })
    expect(got.text).toContain('new text')
    expect(got.text).not.toContain('old text')
    const removed = await kanbanChecklist(env(dir), { id, action: 'remove', itemId })
    expect(removed.text).toContain(`Checklist item ${itemId} removed`)
    const after = await kanbanGetCard(env(dir), { id })
    expect(after.text).not.toContain('Checklist (')
  })

  it('validates card id, item id, empty items and missing card', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Checklist validation' })
    const id = await cardIdByTitle(dir, 'Checklist validation')
    expect((await kanbanChecklist(env(dir), { id: 'nope', action: 'add', items: ['x'] })).text).toContain('Invalid card id: nope')
    expect((await kanbanChecklist(env(dir), { id, action: 'add', items: [] })).text).toContain('items is required')
    expect((await kanbanChecklist(env(dir), { id, action: 'add' })).text).toContain('items is required')
    expect((await kanbanChecklist(env(dir), { id, action: 'update', itemId: 'bad', text: 'x' })).text).toContain('Invalid checklist item id: bad')
    expect((await kanbanChecklist(env(dir), { id: 'c-00000000', action: 'add', items: ['x'] })).text).toContain('Card not found: c-00000000')
  })

  it('toggle is not an agent action: done changes only via user IPC path', async () => {
    const dir = tmpDir('piwright-kanban-tool-')
    await kanbanCreateCard(env(dir), { title: 'Checklist no toggle' })
    const id = await cardIdByTitle(dir, 'Checklist no toggle')
    await kanbanChecklist(env(dir), { id, action: 'add', items: ['criterion'] })
    const picked = await kanbanPickTask(env(dir), { id })
    expect(picked.text).toContain('the user checks items off during acceptance')
  })
})
