/** KanbanService: резолв корня (git/не-git/worktree), CRUD через сервис, CAS-конфликт, вложения. */
import { afterAll, describe, expect, it } from 'vitest'
import { promises as fs, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { join, win32 } from 'node:path'
import { tmpdir } from 'node:os'
import { KanbanService } from '../src/main/kanban/kanban-service'
import { DEFAULT_SETTINGS } from '../src/main/settings/settings'
import { createDefaultBoard, isValidKanbanId, parseKanbanBoard } from '../src/shared/kanban'
import type { ProjectEntry } from '../src/shared/ipc-contracts'

const dirs: string[] = []

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `piwright-kanban-${prefix}-`))
  dirs.push(dir)
  return dir
}

function native(dir: string): ProjectEntry {
  return { kind: 'native', dir }
}

function git(args: string, cwd: string): void {
  execSync(args, { cwd, stdio: 'pipe' })
}

function readBoardFile(file: string): ReturnType<typeof parseKanbanBoard> {
  return parseKanbanBoard(JSON.parse(readFileSync(file, 'utf8')))
}

const service = new KanbanService(() => DEFAULT_SETTINGS)

afterAll(async () => {
  for (const dir of dirs) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('resolveKanbanRoot', () => {
  it('не-git проект → корень = каталог проекта', async () => {
    const dir = tmpDir('nogit')
    expect(await service.resolveKanbanRoot(native(dir))).toBe(dir)
  })

  it('обычный репозиторий → корень репозитория', async () => {
    const dir = tmpDir('repo')
    git('git init', dir)
    expect(win32.basename(await service.resolveKanbanRoot(native(dir)))).toBe(win32.basename(dir))
  })

  it('worktree → корень ГЛАВНОГО репозитория', async () => {
    const main = tmpDir('wtmain')
    git('git init', main)
    git('git config user.email t@t', main)
    git('git config user.name t', main)
    writeFileSync(join(main, 'a.txt'), 'x')
    git('git add .', main)
    git('git commit -m init', main)
    const wt = join(tmpDir('wtlink'), 'wt')
    fs.mkdir(win32.dirname(wt), { recursive: true })
    git(`git worktree add "${wt}" -b wt-branch`, main)
    const root = await service.resolveKanbanRoot(native(wt))
    expect(win32.basename(root)).toBe(win32.basename(main))
    expect(root).not.toBe(wt)
  })
})

describe('CRUD через сервис', () => {
  it('createBoard → getBoard → listBoards → renameBoard → deleteBoard', async () => {
    const project = native(tmpDir('crud'))
    const created = await service.createBoard(project, '  My Board  ')
    expect(created.ok).toBe(true)
    expect(created.board?.name).toBe('My Board')
    expect(created.board?.columns.map((column) => column.name)).toEqual(['Backlog', 'Todo', 'In Progress', 'Review', 'Done'])
    const boardId = created.board!.id

    const got = await service.getBoard(project, boardId)
    expect(got.ok).toBe(true)
    expect(got.board?.rev).toBe(0)

    const listed = await service.listBoards(project)
    expect(listed.ok).toBe(true)
    expect(listed.boards).toHaveLength(1)
    expect(listed.boards[0]).toMatchObject({ id: boardId, name: 'My Board', cards: 0 })

    const renamed = await service.renameBoard(project, boardId, 'Renamed')
    expect(renamed.ok).toBe(true)
    expect(renamed.board?.name).toBe('Renamed')
    expect(renamed.board?.rev).toBe(1)

    expect((await service.getBoard(project, 'b-00000000')).ok).toBe(false)
    expect((await service.renameBoard(project, boardId, '   ')).ok).toBe(false)

    expect((await service.deleteBoard(project, boardId)).ok).toBe(true)
    expect((await service.listBoards(project)).boards).toHaveLength(0)
    expect((await service.deleteBoard(project, boardId)).ok).toBe(true)
  })

  it('карточки: create/update/move/comment', async () => {
    const project = native(tmpDir('cards'))
    const board = (await service.createBoard(project, 'B')).board!
    const boardId = board.id
    const todo = board.columns.find((column) => column.name === 'Todo')!
    const progress = board.columns.find((column) => column.name === 'In Progress')!

    const card = await service.cardCreate(project, boardId, { title: 'Task', description: 'Do it' })
    expect(card.ok).toBe(true)
    const cardId = card.board!.cards[0].id
    expect(card.board!.cards[0].columnId).toBe(board.columns[0].id)

    const updated = await service.cardUpdate(project, boardId, { id: cardId, title: 'Task 2' })
    expect(updated.board!.cards[0].title).toBe('Task 2')

    const moved = await service.cardMove(project, boardId, { id: cardId, columnId: progress.id })
    expect(moved.board!.cards[0].columnId).toBe(progress.id)

    const commented = await service.cardComment(project, boardId, {
      cardId,
      text: 'note',
      session: { id: 's1', title: 'session' },
      commits: [{ hash: 'abc1234', message: 'fix' }]
    })
    const comment = commented.board!.cards[0].comments[0]
    expect(comment.author).toBe('user')
    expect(comment.text).toBe('note')
    expect(comment.session).toEqual({ id: 's1', title: 'session' })
    expect(comment.commits).toEqual([{ hash: 'abc1234', message: 'fix' }])

    expect((await service.cardCreate(project, boardId, { title: '' })).ok).toBe(false)
    expect((await service.cardComment(project, boardId, { cardId, text: '' })).ok).toBe(false)
    expect((await service.cardMove(project, boardId, { id: 'c-00000000', columnId: todo.id })).ok).toBe(false)
  })

  it('комментарии: update/delete только своих', async () => {
    const project = native(tmpDir('comments'))
    const board = (await service.createBoard(project, 'B')).board!
    const boardId = board.id
    const cardId = (await service.cardCreate(project, boardId, { title: 'T' })).board!.cards[0].id
    const commentId = (
      await service.cardComment(project, boardId, { cardId, text: 'draft' })
    ).board!.cards[0].comments[0].id

    const updated = await service.commentUpdate(project, boardId, { cardId, commentId, text: 'edited' })
    expect(updated.board!.cards[0].comments[0].text).toBe('edited')

    expect((await service.commentUpdate(project, boardId, { cardId, commentId, text: '' })).ok).toBe(false)
    expect(
      (await service.commentUpdate(project, boardId, { cardId, commentId: 'm-00000000', text: 'x' })).ok
    ).toBe(false)
    expect((await service.commentUpdate(project, boardId, { cardId: 'c-00000000', commentId, text: 'x' })).ok).toBe(false)

    expect((await service.commentDelete(project, boardId, cardId, commentId)).board!.cards[0].comments).toHaveLength(0)
    expect((await service.commentDelete(project, boardId, cardId, commentId)).ok).toBe(false)

    const agentCommentId = 'm-deadbeef'
    const boardFile = join(project.dir, '.piwright', 'kanban', `${boardId}.json`)
    const raw = JSON.parse(await fs.readFile(boardFile, 'utf8'))
    raw.cards[0].comments.push({ id: agentCommentId, author: 'agent', text: 'agent says', images: [], at: raw.cards[0].createdAt })
    await fs.writeFile(boardFile, JSON.stringify(raw), 'utf8')
    expect((await service.commentUpdate(project, boardId, { cardId, commentId: agentCommentId, text: 'hack' })).ok).toBe(false)
    expect((await service.commentDelete(project, boardId, cardId, agentCommentId)).ok).toBe(false)
  })

  it('колонки и workflow', async () => {
    const project = native(tmpDir('columns'))
    const board = (await service.createBoard(project, 'B')).board!
    const boardId = board.id

    const created = await service.columnCreate(project, boardId, 'Extra')
    expect(created.board!.columns).toHaveLength(6)
    const extra = created.board!.columns[5]

    const renamed = await service.columnRename(project, boardId, extra.id, 'Extra 2')
    expect(renamed.board!.columns[5].name).toBe('Extra 2')

    const moved = await service.columnMove(project, boardId, extra.id, 0)
    expect(moved.board!.columns[0].name).toBe('Extra 2')

    const deleted = await service.columnDelete(project, boardId, extra.id)
    expect(deleted.board!.columns).toHaveLength(5)

    const todoId = board.columns.find((column) => column.name === 'Todo')!.id
    const workflow = await service.workflowSet(project, boardId, todoId, 'custom workflow')
    expect(workflow.board!.workflows.find((item) => item.columnId === todoId)!.text).toBe('custom workflow')
    expect(workflow.board!.rev).toBe(5)

    const reviewId = (await service.getBoard(project, boardId)).board!.columns.find((column) => column.name === 'Review')!.id
    const added = await service.workflowSet(project, boardId, reviewId, 'review steps')
    expect(added.board!.workflows).toHaveLength(2)
    const removed = await service.workflowDelete(project, boardId, reviewId)
    expect(removed.board!.workflows).toHaveLength(1)

    expect((await service.columnDelete(project, boardId, board.columns[0].id)).ok).toBe(true)
    let current = (await service.getBoard(project, boardId)).board!
    while (current.columns.length > 1) {
      expect((await service.columnDelete(project, boardId, current.columns[0].id)).ok).toBe(true)
      current = (await service.getBoard(project, boardId)).board!
    }
    expect((await service.columnDelete(project, boardId, current.columns[0].id)).ok).toBe(false)
  })
})

describe('CAS', () => {
  it('внешняя запись между чтением и мутацией — retry поверх свежих данных', async () => {
    const project = native(tmpDir('cas'))
    const dir = win32.join(await service.resolveKanbanRoot(project), '.piwright', 'kanban')
    const board = (await service.createBoard(project, 'B')).board!
    const boardId = board.id
    const file = win32.join(dir, `${boardId}.json`)

    const card = await service.cardCreate(project, boardId, { title: 'First' })
    expect(card.ok).toBe(true)
    const cardId = card.board!.cards[0].id

    const external = readBoardFile(file)!
    await fs.writeFile(
      file,
      JSON.stringify({ ...external, rev: external.rev + 10 }),
      'utf8'
    )

    const renamed = await service.cardUpdate(project, boardId, { id: cardId, title: 'After conflict' })
    expect(renamed.ok).toBe(true)
    const onDisk = readBoardFile(file)!
    expect(onDisk.rev).toBe(external.rev + 11)
    expect(onDisk.cards[0].title).toBe('After conflict')
  })

  it('параллельные мутации: все применены, rev сходится, мусорных tmp/lock нет', async () => {
    const project = native(tmpDir('cas-parallel'))
    const dir = win32.join(await service.resolveKanbanRoot(project), '.piwright', 'kanban')
    const board = (await service.createBoard(project, 'B')).board!
    const boardId = board.id
    const file = win32.join(dir, `${boardId}.json`)
    const baseRev = readBoardFile(file)!.rev

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => service.cardCreate(project, boardId, { title: `Card ${i}` }))
    )
    expect(results.map((r) => r.error).filter((e) => e !== null)).toEqual([])
    expect(results.every((r) => r.ok)).toBe(true)

    const onDisk = readBoardFile(file)!
    expect(onDisk.rev).toBe(baseRev + 12)
    expect(onDisk.cards).toHaveLength(12)
    for (const name of await fs.readdir(dir)) {
      expect(name.endsWith('.tmp')).toBe(false)
      expect(name.endsWith('.lock')).toBe(false)
    }
  })
})

describe('recordQa', () => {
  it('пары пишутся в карточки, привязанные к сессии; чужие не трогаются', async () => {
    const project = native(tmpDir('qa'))
    const boardId = (await service.createBoard(project, 'B')).board!.id
    const linked = (await service.cardCreate(project, boardId, { title: 'Linked' })).board!.cards[0].id
    const other = (await service.cardCreate(project, boardId, { title: 'Other' })).board!.cards[1].id
    await service.cardComment(project, boardId, { cardId: linked, text: 'link', session: { id: 'sess-1', title: 'Session' } })

    await service.recordQa(project, 'sess-1', [{ question: 'Which auth?', answer: 'jwt' }])

    const board = (await service.getBoard(project, boardId)).board!
    const linkedCard = board.cards.find((c) => c.id === linked)!
    expect(linkedCard.qa).toHaveLength(1)
    expect(linkedCard.qa![0]).toMatchObject({ question: 'Which auth?', answer: 'jwt' })
    expect(isValidKanbanId(linkedCard.qa![0].id, 'q')).toBe(true)
    expect(board.cards.find((c) => c.id === other)!.qa).toBeUndefined()

    await service.recordQa(project, 'sess-1', [{ question: 'Second?', answer: 'yes' }])
    const again = (await service.getBoard(project, boardId)).board!
    expect(again.cards.find((c) => c.id === linked)!.qa).toHaveLength(2)
  })

  it('без привязанных карточек и с пустым списком — no-op без ошибок', async () => {
    const project = native(tmpDir('qa-empty'))
    await service.createBoard(project, 'B')
    await expect(service.recordQa(project, 'no-such-session', [{ question: 'q', answer: 'a' }])).resolves.toBeUndefined()
    await expect(service.recordQa(project, 'sess', [])).resolves.toBeUndefined()
  })
})

describe('putAttachment', () => {
  it('base64 → файл + относительный путь + .gitignore', async () => {
    const project = native(tmpDir('att'))
    const result = await service.putAttachment(project, 'shot.png', Buffer.from('png-bytes').toString('base64'))
    expect(result.ok).toBe(true)
    expect(result.path).toBe(`attachments/${result.name}`)

    const root = await service.resolveKanbanRoot(project)
    const written = await fs.readFile(win32.join(root, '.piwright', 'kanban', 'attachments', result.name))
    expect(written.toString()).toBe('png-bytes')

    const gitignore = await fs.readFile(win32.join(root, '.gitignore'), 'utf8')
    expect(gitignore).toContain('.piwright/kanban/attachments/')

    const again = await service.putAttachment(project, 'shot.png', Buffer.from('x').toString('base64'))
    expect(again.name).not.toBe(result.name)
    expect(again.name.startsWith('shot-')).toBe(true)
  })
})

describe('stale rev и quarantine', () => {
  it('stale rev из UI: мутация с полными заменами отклонена, доска не тронута', async () => {
    const project = native(tmpDir('stale-rev'))
    const boardId = (await service.createBoard(project, 'B')).board!.id
    const cardId = (await service.cardCreate(project, boardId, { title: 'T', description: 'agent text' })).board!.cards[0].id

    const stale = (await service.getBoard(project, boardId)).board!.rev - 1
    const rejected = await service.cardUpdate(project, boardId, { id: cardId, description: 'ui text', rev: stale })
    expect(rejected.ok).toBe(false)
    expect(rejected.error).toContain('Board has changed')
    expect(rejected.error).toContain('refresh the board')
    let onDisk = readBoardFile(join(project.dir, '.piwright', 'kanban', `${boardId}.json`))!
    expect(onDisk.cards[0].description).toBe('agent text')

    const commentId = (await service.cardComment(project, boardId, { cardId, text: 'note' })).board!.cards[0].comments[0].id
    const staleComment = (await service.getBoard(project, boardId)).board!.rev - 1
    const rejectedComment = await service.commentUpdate(project, boardId, { cardId, commentId, text: 'hack', rev: staleComment })
    expect(rejectedComment.ok).toBe(false)
    expect(rejectedComment.error).toContain('Board has changed')
    onDisk = readBoardFile(join(project.dir, '.piwright', 'kanban', `${boardId}.json`))!
    expect(onDisk.cards[0].comments[0].text).toBe('note')

    const fresh = (await service.getBoard(project, boardId)).board!.rev
    const applied = await service.cardUpdate(project, boardId, { id: cardId, title: 'Renamed', rev: fresh })
    expect(applied.ok).toBe(true)
  })

  it('битый файл доски: quarantine, getBoard с явной ошибкой, listBoards его скрывает', async () => {
    const project = native(tmpDir('corrupt'))
    const boardId = (await service.createBoard(project, 'B')).board!.id
    const file = join(project.dir, '.piwright', 'kanban', `${boardId}.json`)
    await fs.writeFile(file, '{broken json', 'utf8')

    const got = await service.getBoard(project, boardId)
    expect(got.ok).toBe(false)
    expect(got.error).toContain('corrupted, quarantined')
    expect(existsSync(file)).toBe(false)
    const quarantined = (await fs.readdir(join(project.dir, '.piwright', 'kanban'))).filter((name) => name.includes('.corrupt-'))
    expect(quarantined).toHaveLength(1)
    expect((await fs.readFile(join(project.dir, '.piwright', 'kanban', quarantined[0]))).toString()).toBe('{broken json')

    const listed = await service.listBoards(project)
    expect(listed.ok).toBe(true)
    expect(listed.boards).toHaveLength(0)
  })

  it('параллельные putAttachment с одним именем: оба успешны, файлы разные', async () => {
    const project = native(tmpDir('att-race'))
    const results = await Promise.all(
      Array.from({ length: 6 }, () => service.putAttachment(project, 'shot.png', Buffer.from('x').toString('base64')))
    )
    expect(results.every((r) => r.ok)).toBe(true)
    expect(new Set(results.map((r) => r.name)).size).toBe(6)
  })
})

describe('миграция .pi/kanban → .piwright/kanban', () => {
  it('rename каталога при первом обращении, опустевшая .pi удаляется', async () => {
    const project = native(tmpDir('migrate'))
    const legacy = join(project.dir, '.pi', 'kanban')
    await fs.mkdir(legacy, { recursive: true })
    const board = createDefaultBoard('Old')
    await fs.writeFile(join(legacy, `${board.id}.json`), JSON.stringify(board), 'utf8')

    const listed = await service.listBoards(project)
    expect(listed.ok).toBe(true)
    expect(listed.boards).toHaveLength(1)
    expect(listed.boards[0].id).toBe(board.id)
    expect(existsSync(legacy)).toBe(false)
    expect(existsSync(join(project.dir, '.pi'))).toBe(false)
    expect(existsSync(join(project.dir, '.piwright', 'kanban', `${board.id}.json`))).toBe(true)
  })

  it('.pi с другим содержимым не удаляется', async () => {
    const project = native(tmpDir('migrate-keep'))
    const legacy = join(project.dir, '.pi', 'kanban')
    await fs.mkdir(legacy, { recursive: true })
    await fs.writeFile(join(project.dir, '.pi', 'keep.txt'), 'x', 'utf8')
    const board = createDefaultBoard('B')
    await fs.writeFile(join(legacy, `${board.id}.json`), JSON.stringify(board), 'utf8')

    expect((await service.listBoards(project)).boards).toHaveLength(1)
    expect(existsSync(join(project.dir, '.pi', 'keep.txt'))).toBe(true)
    expect(existsSync(legacy)).toBe(false)
  })

  it('обе папки есть — мерж: доски из старой переносятся, существующие не затираются', async () => {
    const project = native(tmpDir('migrate-both'))
    const legacy = join(project.dir, '.pi', 'kanban')
    await fs.mkdir(legacy, { recursive: true })
    const oldBoard = createDefaultBoard('Old')
    await fs.writeFile(join(legacy, `${oldBoard.id}.json`), JSON.stringify(oldBoard), 'utf8')
    const newBoard = createDefaultBoard('New')
    const fresh = join(project.dir, '.piwright', 'kanban')
    await fs.mkdir(fresh, { recursive: true })
    await fs.writeFile(join(fresh, `${newBoard.id}.json`), JSON.stringify(newBoard), 'utf8')
    const shared = createDefaultBoard('Shared')
    await fs.writeFile(join(legacy, `${shared.id}.json`), JSON.stringify({ ...shared, name: 'LegacyShared' }), 'utf8')
    await fs.writeFile(join(fresh, `${shared.id}.json`), JSON.stringify(shared), 'utf8')

    const listed = await service.listBoards(project)
    expect(listed.boards.map((b) => b.id).sort()).toEqual([newBoard.id, oldBoard.id, shared.id].sort())
    expect(existsSync(join(legacy, `${oldBoard.id}.json`))).toBe(false)
    const merged = JSON.parse(await fs.readFile(join(fresh, `${shared.id}.json`), 'utf8'))
    expect(merged.name).toBe('Shared')
    expect(existsSync(join(legacy, `${shared.id}.json`))).toBe(true)
    expect(existsSync(join(project.dir, '.pi'))).toBe(true)
  })
})

describe('getAttachment и картинки в карточке/комментарии', () => {
  it('getAttachment: dataUrl по валидному пути, ошибка на чужом/битом пути', async () => {
    const project = native(tmpDir('attget'))
    const put = await service.putAttachment(project, 'pic.png', Buffer.from('png-bytes').toString('base64'))
    expect(put.ok).toBe(true)

    const got = await service.getAttachment(project, put.path)
    expect(got.ok).toBe(true)
    expect(got.dataUrl).toBe(`data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`)

    expect((await service.getAttachment(project, '../evil.png')).ok).toBe(false)
    expect((await service.getAttachment(project, 'attachments/missing.png')).ok).toBe(false)
    expect((await service.getAttachment(project, 'attachments/note.txt')).ok).toBe(false)
  })

  it('cardUpdate images и cardComment images: валидные пути сохраняются, мусор отфильтрован', async () => {
    const project = native(tmpDir('cardimg'))
    const boardId = (await service.createBoard(project, 'B')).board!.id
    const cardId = (await service.cardCreate(project, boardId, { title: 'T' })).board!.cards[0].id

    const updated = await service.cardUpdate(project, boardId, {
      id: cardId,
      images: ['attachments/a.png', '../evil.png'],
    })
    expect(updated.board!.cards[0].images).toEqual(['attachments/a.png'])

    const commented = await service.cardComment(project, boardId, {
      cardId,
      text: 'with pic',
      images: ['attachments/b.jpg', '/abs.png'],
    })
    expect(commented.board!.cards[0].comments[0].images).toEqual(['attachments/b.jpg'])
  })
})

describe('checklistUpdate через сервис', () => {
  it('add → toggle → update → remove: полный цикл от лица пользователя', async () => {
    const project = native(tmpDir('checklist'))
    const boardId = (await service.createBoard(project, 'B')).board!.id
    const cardId = (await service.cardCreate(project, boardId, { title: 'T' })).board!.cards[0].id

    const added = await service.checklistUpdate(project, boardId, { cardId, op: 'add', items: ['build green', 'tests pass'] })
    expect(added.ok).toBe(true)
    const checklist = added.board!.cards[0].checklist!
    expect(checklist).toHaveLength(2)
    expect(checklist.every((item) => isValidKanbanId(item.id, 'k'))).toBe(true)

    const toggled = await service.checklistUpdate(project, boardId, { cardId, op: 'toggle', itemId: checklist[0].id, done: true })
    expect(toggled.board!.cards[0].checklist![0]).toMatchObject({ done: true, text: 'build green' })

    const updated = await service.checklistUpdate(project, boardId, { cardId, op: 'update', itemId: checklist[1].id, text: 'tests green' })
    expect(updated.board!.cards[0].checklist![1].text).toBe('tests green')

    const removed = await service.checklistUpdate(project, boardId, { cardId, op: 'remove', itemId: checklist[0].id })
    expect(removed.board!.cards[0].checklist!.map((item) => item.id)).toEqual([checklist[1].id])
  })

  it('невалидные входы: op, itemId, текст, карточка — ok:false без исключений', async () => {
    const project = native(tmpDir('checklist-bad'))
    const boardId = (await service.createBoard(project, 'B')).board!.id
    const cardId = (await service.cardCreate(project, boardId, { title: 'T' })).board!.cards[0].id

    expect((await service.checklistUpdate(project, boardId, { cardId, op: 'add', items: [] })).ok).toBe(false)
    expect((await service.checklistUpdate(project, boardId, { cardId, op: 'add', items: ['   '] })).ok).toBe(false)
    expect((await service.checklistUpdate(project, boardId, { cardId, op: 'toggle', itemId: 'bad', done: true })).ok).toBe(false)
    expect((await service.checklistUpdate(project, boardId, { cardId, op: 'toggle', itemId: 'k-00000000', done: true })).ok).toBe(false)
    expect((await service.checklistUpdate(project, boardId, { cardId, op: 'toggle', itemId: 'k-00000000', done: 'yes' as unknown as boolean })).ok).toBe(false)
    expect((await service.checklistUpdate(project, boardId, { cardId, op: 'update', itemId: 'k-00000000', text: '' })).ok).toBe(false)
    expect((await service.checklistUpdate(project, boardId, { cardId: 'c-00000000', op: 'add', items: ['x'] })).ok).toBe(false)
    expect((await service.checklistUpdate(project, boardId, { cardId, op: 'nope' as never })).ok).toBe(false)
  })

  it('stale rev: toggle с устаревшим rev отклоняется с подсказкой обновить доску', async () => {
    const project = native(tmpDir('checklist-rev'))
    const boardId = (await service.createBoard(project, 'B')).board!.id
    const cardId = (await service.cardCreate(project, boardId, { title: 'T' })).board!.cards[0].id
    const added = await service.checklistUpdate(project, boardId, { cardId, op: 'add', items: ['x'] })
    const itemId = added.board!.cards[0].checklist![0].id
    const stale = await service.checklistUpdate(project, boardId, { cardId, op: 'toggle', itemId, done: true, rev: 0 })
    expect(stale.ok).toBe(false)
    expect(stale.error).toContain('Board has changed')
  })
})
