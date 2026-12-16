/** GitService против реального временного репозитория (native-бэкенд, настоящий git CLI). */
import { execSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GitService } from '../src/main/git/git-service'
import { DEFAULT_SETTINGS } from '../src/main/settings/settings'
import type { ProjectEntry } from '../src/shared/ipc-contracts'

const settings = { ...DEFAULT_SETTINGS }
let dir: string
let remote: string
let project: ProjectEntry
let git: GitService

function run(command: string): void {
  execSync(command, { cwd: dir, stdio: 'pipe' })
}

/** Команда, которая ДОЛЖНА упасть (создание конфликта) — код выхода не проверяем. */
function runAllowFail(command: string): void {
  try {
    execSync(command, { cwd: dir, stdio: 'pipe' })
  } catch {
    // ожидаемый конфликт
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'piwright-git-'))
  remote = mkdtempSync(join(tmpdir(), 'piwright-git-remote-'))
  project = { kind: 'native', dir }
  git = new GitService(() => settings)
  execSync('git init -q -b main', { cwd: dir, stdio: 'pipe' })
  execSync('git config core.autocrlf false', { cwd: dir, stdio: 'pipe' })
  run('git config user.email test@test')
  run('git config user.name test')
  writeFileSync(join(dir, 'a.txt'), 'hello')
  run('git add .')
  run('git commit -q -m init')
  execSync('git init -q --bare -b main', { cwd: remote, stdio: 'pipe' })
  run(`git remote add origin "${remote}"`)
  run('git push -q -u origin main')
}, 30_000)

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
  rmSync(remote, { recursive: true, force: true })
})

describe('GitService against a real repository', () => {
  it('status reports a clean tree', async () => {
    const result = await git.status(project)
    expect(result.ok).toBe(true)
    expect(result.status?.branch).toBe('main')
    expect(result.status?.upstream).toBe('origin/main')
    expect(result.status?.entries).toEqual([])
  })

  it('status reports modified and untracked files', async () => {
    writeFileSync(join(dir, 'a.txt'), 'world')
    writeFileSync(join(dir, 'b.txt'), 'new')
    const result = await git.status(project)
    const paths = result.status?.entries.map((e) => [e.path, e.index, e.worktree, e.untracked])
    expect(paths).toContainEqual(['a.txt', '.', 'M', false])
    expect(paths).toContainEqual(['b.txt', '.', '?', true])
  })

  it('fileDiff returns HEAD version and disk version', async () => {
    const result = await git.fileDiff(project, 'a.txt')
    expect(result.ok).toBe(true)
    expect(result.original).toBe('hello')
    expect(result.modified).toBe('world')
  })

  it('fileDiff of an untracked file has an empty original', async () => {
    const result = await git.fileDiff(project, 'b.txt')
    expect(result.ok).toBe(true)
    expect(result.original).toBe('')
    expect(result.modified).toBe('new')
  })

  it('stage and unstage move entries between index and worktree', async () => {
    expect((await git.stage(project, ['a.txt', 'b.txt'])).ok).toBe(true)
    let status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'a.txt')).toMatchObject({ index: 'M', worktree: '.' })
    expect(status.status?.entries.find((e) => e.path === 'b.txt')).toMatchObject({ index: 'A', worktree: '.' })

    expect((await git.unstage(project, ['b.txt'])).ok).toBe(true)
    status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'b.txt')).toMatchObject({ index: '.', untracked: true })
  })

  it('fileDiff of a staged new file has an empty original', async () => {
    const result = await git.fileDiff(project, 'b.txt')
    expect(result.original).toBe('')
  })

  it('discard reverts a modified tracked file to HEAD', async () => {
    writeFileSync(join(dir, 'a.txt'), 'changed')
    expect((await git.discard(project, ['a.txt'])).ok).toBe(true)
    const status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'a.txt')).toBeUndefined()
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('hello')
  })

  it('discard of a staged new file unstages and removes it', async () => {
    writeFileSync(join(dir, 'new-staged.txt'), 'data')
    await git.stage(project, ['new-staged.txt'])
    expect((await git.discard(project, ['new-staged.txt'])).ok).toBe(true)
    const status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'new-staged.txt')).toBeUndefined()
    expect(() => readFileSync(join(dir, 'new-staged.txt'))).toThrow()
  })

  it('discard of an untracked file deletes it from disk', async () => {
    writeFileSync(join(dir, 'untracked.txt'), 'data')
    expect((await git.discard(project, ['untracked.txt'])).ok).toBe(true)
    expect(() => readFileSync(join(dir, 'untracked.txt'))).toThrow()
  })

  it('discard of a staged rename restores the original file', async () => {
    run('git mv a.txt renamed.txt')
    expect((await git.discard(project, ['renamed.txt'])).ok).toBe(true)
    const status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'renamed.txt')).toBeUndefined()
    expect(status.status?.entries.find((e) => e.path === 'a.txt')).toBeUndefined()
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('hello')
    // Восстанавливаем состояние для последующих тестов (a.txt изменён и в индексе).
    writeFileSync(join(dir, 'a.txt'), 'world')
    await git.stage(project, ['a.txt'])
  })

  it('discard with an empty list fails', async () => {
    expect((await git.discard(project, [])).ok).toBe(false)
  })

  it('commit records a log entry and clears staged files', async () => {
    expect((await git.commit(project, 'add b.txt\n\nbody line')).ok).toBe(true)
    const status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'a.txt')).toBeUndefined()
    const log = await git.log(project)
    expect(log.entries[0]?.subject).toBe('add b.txt')
    expect(log.entries.length).toBeGreaterThanOrEqual(2)
  })

  it('commit with empty staged area fails with a git error', async () => {
    const result = await git.commit(project, 'nothing to commit')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('nothing added to commit')
  })

  it('commit with amend folds staged changes into HEAD without adding a commit', async () => {
    const before = await git.log(project)
    writeFileSync(join(dir, 'a.txt'), 'amended')
    await git.stage(project, ['a.txt'])
    expect((await git.commit(project, 'amended subject\n\namended body', true)).ok).toBe(true)
    const after = await git.log(project)
    expect(after.entries[0]?.subject).toBe('amended subject')
    expect(after.entries.length).toBe(before.entries.length)
    const status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'a.txt')).toBeUndefined()
  })

  it('headMessage returns the HEAD commit message', async () => {
    const result = await git.headMessage(project)
    expect(result.ok).toBe(true)
    expect(result.message).toBe('amended subject\n\namended body')
  })

  it('push sends commits to the remote', async () => {
    writeFileSync(join(dir, 'a.txt'), 'third')
    await git.stage(project, ['a.txt'])
    await git.commit(project, 'third')
    const before = await git.status(project)
    expect(before.status?.ahead).toBeGreaterThan(0)
    expect((await git.push(project)).ok).toBe(true)
    const after = await git.status(project)
    expect(after.status?.ahead).toBe(0)
  })

  it('branches lists local branches, checkout switches, create makes a branch', async () => {
    const listed = await git.branches(project)
    expect(listed.ok).toBe(true)
    expect(listed.branches).toContain('main')

    expect((await git.checkout(project, 'feature/x', true)).ok).toBe(true)
    let status = await git.status(project)
    expect(status.status?.branch).toBe('feature/x')
    expect((await git.branches(project)).branches).toContain('feature/x')

    expect((await git.checkout(project, 'main', false)).ok).toBe(true)
    status = await git.status(project)
    expect(status.status?.branch).toBe('main')

    expect((await git.checkout(project, 'missing-branch', false)).ok).toBe(false)
    expect((await git.checkout(project, 'bad name with spaces', true)).ok).toBe(false)
    expect((await git.checkout(project, '  ', true)).ok).toBe(false)
  })

  it('branch rename, delete and checkout with start point', async () => {
    expect((await git.checkout(project, 'tmp', true)).ok).toBe(true)
    run('git commit -q --allow-empty -m base-commit')
    expect((await git.renameBranch(project, 'no-such', 'x')).ok).toBe(false)
    expect((await git.renameBranch(project, 'tmp', 'renamed')).ok).toBe(true)
    expect((await git.branches(project)).branches).toContain('renamed')
    expect((await git.checkout(project, 'main', false)).ok).toBe(true)

    expect((await git.checkout(project, 'from-base', true, 'renamed')).ok).toBe(true)
    const log = await git.log(project)
    expect(log.entries[0]?.subject).toBe('base-commit')
    expect((await git.checkout(project, 'main', false)).ok).toBe(true)

    expect((await git.deleteBranch(project, 'main')).ok).toBe(false)
    expect((await git.deleteBranch(project, 'from-base')).ok).toBe(false)
    expect((await git.checkout(project, 'merged-b', true)).ok).toBe(true)
    expect((await git.checkout(project, 'main', false)).ok).toBe(true)
    expect((await git.deleteBranch(project, 'merged-b')).ok).toBe(true)
    expect((await git.branches(project)).branches).not.toContain('merged-b')
  })

  it('checkout blocked by local changes reports the files and switches nothing', async () => {
    run('git checkout -q -b blocked-target')
    writeFileSync(join(dir, 'a.txt'), 'target-version')
    run('git commit -q -am target')
    run('git checkout -q main')
    writeFileSync(join(dir, 'a.txt'), 'local-edit')

    const blocked = await git.checkout(project, 'blocked-target', false)
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain('would be overwritten by checkout')
    expect(blocked.error).toContain('a.txt')
    const status = await git.status(project)
    expect(status.status?.branch).toBe('main')
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('local-edit')
  })

  it('smart checkout rolls back when the stashed changes conflict with the target', async () => {
    const result = await git.checkout(project, 'blocked-target', false, undefined, undefined, 'smart')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('aborted')
    const status = await git.status(project)
    expect(status.status?.branch).toBe('main')
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('local-edit')
    expect(execSync('git stash list', { cwd: dir, stdio: 'pipe' }).toString().trim()).toBe('')
  })

  it('force checkout discards local changes and switches', async () => {
    const result = await git.checkout(project, 'blocked-target', false, undefined, undefined, 'force')
    expect(result.ok).toBe(true)
    const status = await git.status(project)
    expect(status.status?.branch).toBe('blocked-target')
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('target-version')
    run('git checkout -q -f main')
  })

  it('smart checkout keeps changes when they merge cleanly onto the target', async () => {
    run('git checkout -q -b smart-base')
    writeFileSync(join(dir, 'a.txt'), 'l1\nl2\nl3\n')
    run('git commit -q -am base3')
    run('git checkout -q -b smart-target')
    writeFileSync(join(dir, 'a.txt'), 'L1\nl2\nl3\n')
    run('git commit -q -am target-first')
    run('git checkout -q smart-base')
    writeFileSync(join(dir, 'a.txt'), 'l1\nl2\nL3\n')

    const result = await git.checkout(project, 'smart-target', false, undefined, undefined, 'smart')
    expect(result.ok).toBe(true)
    const status = await git.status(project)
    expect(status.status?.branch).toBe('smart-target')
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('L1\nl2\nL3\n')
    expect(execSync('git stash list', { cwd: dir, stdio: 'pipe' }).toString().trim()).toBe('')
    run('git checkout -q -f main')
  })

  it('status fails outside a repository', async () => {
    const notARepo = mkdtempSync(join(tmpdir(), 'piwright-nogit-'))
    try {
      const result = await git.status({ kind: 'native', dir: notARepo })
      expect(result.ok).toBe(false)
      expect(result.error).toContain('not a git repository')
    } finally {
      rmSync(notARepo, { recursive: true, force: true })
    }
  })

  it('firstCommitSubject returns the oldest commit reachable from source but not target', async () => {
    run('git checkout -q -b mr-src')
    try {
      run('git commit -q --allow-empty -m older-subject')
      run('git commit -q --allow-empty -m newer-subject')
      expect(await git.firstCommitSubject(project, 'mr-src', 'main')).toMatchObject({ ok: true, subject: 'older-subject' })
      expect((await git.firstCommitSubject(project, 'mr-src', 'mr-src')).subject).toBeNull()
      expect((await git.firstCommitSubject(project, '-bad', 'main')).ok).toBe(false)
    } finally {
      run('git checkout -q main')
      run('git branch -q -D mr-src')
    }
  })
})

describe('GitService commit history', () => {
  let commit: string
  let rootCommit: string

  beforeAll(() => {
    writeFileSync(join(dir, 'a.txt'), 'fourth')
    writeFileSync(join(dir, 'c.txt'), 'added')
    run('git add .')
    run('git commit -q -m history-commit')
    commit = execSync('git rev-parse HEAD', { cwd: dir, encoding: 'utf8' }).trim()
    rootCommit = execSync('git rev-list --max-parents=0 HEAD', { cwd: dir, encoding: 'utf8' }).trim()
  })

  it('log returns author, date, parents and refs', async () => {
    const log = await git.log(project)
    const head = log.entries[0]
    expect(head?.subject).toBe('history-commit')
    expect(head?.author).toBe('test')
    expect(head?.date).toBeGreaterThan(0)
    expect(head?.parents.length).toBe(1)
    expect(head?.refs).toContain('HEAD -> main')
  })

  it('commitFiles lists changed files of a commit', async () => {
    const result = await git.commitFiles(project, commit)
    expect(result.ok).toBe(true)
    expect(result.files).toContainEqual({ status: 'M', path: 'a.txt', origPath: null })
    expect(result.files).toContainEqual({ status: 'A', path: 'c.txt', origPath: null })
  })

  it('commitFiles rejects an invalid hash', async () => {
    expect((await git.commitFiles(project, 'drop table;')).ok).toBe(false)
  })

  it('commitFileDiff returns parent and commit versions', async () => {
    const result = await git.commitFileDiff(project, commit, 'a.txt')
    expect(result.ok).toBe(true)
    expect(result.original).toBe('third')
    expect(result.modified).toBe('fourth')
  })

  it('commitFileDiff of an added file has an empty original, of a deleted file — empty modified', async () => {
    const added = await git.commitFileDiff(project, commit, 'c.txt')
    expect(added.ok).toBe(true)
    expect(added.original).toBe('')
    expect(added.modified).toBe('added')

    run('git rm -q c.txt')
    run('git commit -q -m remove-c')
    const remove = execSync('git rev-parse HEAD', { cwd: dir, encoding: 'utf8' }).trim()
    const deleted = await git.commitFileDiff(project, remove, 'c.txt')
    expect(deleted.ok).toBe(true)
    expect(deleted.original).toBe('added')
    expect(deleted.modified).toBe('')
  })

  it('commitFileDiff of the root commit has an empty original', async () => {
    const result = await git.commitFileDiff(project, rootCommit, 'a.txt')
    expect(result.ok).toBe(true)
    expect(result.original).toBe('')
    expect(result.modified).toBe('hello')
  })

  it('commitFileDiff rejects invalid input', async () => {
    expect((await git.commitFileDiff(project, 'zz', 'a.txt')).ok).toBe(false)
    expect((await git.commitFileDiff(project, commit, '')).ok).toBe(false)
  })

  it('log paginates: 50 per page, hasMore, skip works', async () => {
    const total = 55
    for (let i = 0; i < total; i++) run('git commit -q --allow-empty -m bulk-' + i)
    const page0 = await git.log(project, 0)
    expect(page0.entries.length).toBe(50)
    expect(page0.hasMore).toBe(true)
    expect(page0.entries[0]?.subject).toBe('bulk-54')
    const page1 = await git.log(project, 1)
    expect(page1.entries.length).toBeGreaterThanOrEqual(5)
    expect(page1.hasMore).toBe(false)
    expect(page1.entries[0]?.subject).toBe('bulk-4')
    // Страницы не пересекаются
    const hashes0 = new Set(page0.entries.map((e) => e.hash))
    expect(page1.entries.every((e) => !hashes0.has(e.hash))).toBe(true)
  }, 30000)
})

describe('GitService with a nested repository (bug 8)', () => {
  let outer: string
  let project: ProjectEntry

  function gitIn(dir: string, command: string): void {
    execSync(command, { cwd: dir, stdio: 'pipe' })
  }

  beforeAll(() => {
    outer = mkdtempSync(join(tmpdir(), 'piwright-git-nested-'))
    project = { kind: 'native', dir: outer }
    gitIn(outer, 'git init -q -b main')
gitIn(outer, 'git config core.autocrlf false')
    gitIn(outer, 'git config user.email test@test')
    gitIn(outer, 'git config user.name test')
    writeFileSync(join(outer, 'root.txt'), 'root')
    gitIn(outer, 'git add .')
    gitIn(outer, 'git commit -q -m init')
    const nested = join(outer, 'spec')
    mkdirSync(nested)
    gitIn(nested, 'git init -q -b main')
    gitIn(nested, 'git config user.email test@test')
    gitIn(nested, 'git config user.name test')
    writeFileSync(join(nested, 'inner.txt'), 'inner')
    gitIn(nested, 'git add .')
    gitIn(nested, 'git commit -q -m init')
  }, 30_000)

  afterAll(() => {
    rmSync(outer, { recursive: true, force: true })
  })

  it('status returns entries of the selected repository only (no nested merge)', async () => {
    writeFileSync(join(outer, 'root.txt'), 'changed')
    writeFileSync(join(outer, 'spec', 'inner.txt'), 'changed')
    writeFileSync(join(outer, 'spec', 'new.txt'), 'new')
    const root = await git.status(project)
    expect(root.ok).toBe(true)
    const rootPaths = root.status?.entries.map((e) => e.path)
    expect(rootPaths).toContainEqual('root.txt')
    expect(rootPaths?.some((p) => p.startsWith('spec'))).toBe(false)
    const nested = await git.status(project, 'spec')
    expect(nested.ok).toBe(true)
    const paths = nested.status?.entries.map((e) => [e.path, e.repoRoot])
    expect(paths).toContainEqual(['spec/inner.txt', join(outer, 'spec')])
    expect(paths).toContainEqual(['spec/new.txt', join(outer, 'spec')])
    expect(nested.status?.branch).toBe('main')
  })

  it('fileDiff routes to the nested repository', async () => {
    const result = await git.fileDiff(project, 'spec/inner.txt')
    expect(result.ok).toBe(true)
    expect(result.original).toBe('inner')
    expect(result.modified).toBe('changed')
  })

  it('stage, unstage and commit route to the nested repository', async () => {
    expect((await git.stage(project, ['spec/new.txt', 'root.txt'])).ok).toBe(true)
    let status = await git.status(project, 'spec')
    expect(status.status?.entries.find((e) => e.path === 'spec/new.txt')).toMatchObject({ index: 'A' })
    status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'root.txt')).toMatchObject({ index: 'M' })

    expect((await git.unstage(project, ['root.txt'])).ok).toBe(true)
    status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'root.txt')).toMatchObject({ index: '.' })

    expect((await git.commit(project, 'nested commit', false, 'spec')).ok).toBe(true)
    status = await git.status(project, 'spec')
    expect(status.status?.entries.find((e) => e.path === 'spec/new.txt')).toBeUndefined()
    const log = execSync('git log --oneline -n 1', { cwd: join(outer, 'spec'), encoding: 'utf8' })
    expect(log).toContain('nested commit')
  })

  it('commit with amend routes to the nested repository and headMessage reads its HEAD', async () => {
    writeFileSync(join(outer, 'spec', 'extra.txt'), 'amended-nested')
    await git.stage(project, ['spec/extra.txt'])
    const before = await git.log(project, 0, { all: true, repo: 'spec' })
    expect((await git.commit(project, 'nested amended', true, 'spec')).ok).toBe(true)
    const after = await git.log(project, 0, { all: true, repo: 'spec' })
    expect(after.entries[0]?.subject).toBe('nested amended')
    expect(after.entries.length).toBe(before.entries.length)
    expect((await git.headMessage(project, 'spec')).message).toBe('nested amended')
  })

  it('repos lists the project and the nested repository', async () => {
    const result = await git.repos(project)
    expect(result.ok).toBe(true)
    expect(result.repos).toEqual([
      { rel: '', name: outer.split(/[\\/]/).pop() },
      { rel: 'spec', name: 'spec' }
    ])
  })

  it('log with repo filter reads the nested repository history', async () => {
    gitIn(join(outer, 'spec'), 'git commit -q --allow-empty -m inner-only')
    const main = await git.log(project, 0, { all: true })
    expect(main.entries.some((e) => e.subject === 'inner-only')).toBe(false)
    const nested = await git.log(project, 0, { all: true, repo: 'spec' })
    expect(nested.entries.some((e) => e.subject === 'inner-only')).toBe(true)
  })

  it('commitFiles and commitFileDiff accept the nested repository', async () => {
    writeFileSync(join(outer, 'spec', 'inner.txt'), 'second')
    gitIn(join(outer, 'spec'), 'git add .')
    gitIn(join(outer, 'spec'), 'git commit -q -m inner-second')
    const hash = execSync('git rev-parse HEAD', { cwd: join(outer, 'spec'), encoding: 'utf8' }).trim()
    const files = await git.commitFiles(project, hash, 'spec')
    expect(files.ok).toBe(true)
    expect(files.files).toContainEqual({ status: 'M', path: 'inner.txt', origPath: null })
    // Без repo коммит вложенного репо в главном не виден
    expect((await git.commitFiles(project, hash)).ok).toBe(false)
    const diff = await git.commitFileDiff(project, hash, 'inner.txt', 'spec')
    expect(diff.ok).toBe(true)
    expect(diff.original).toBe('inner')
    expect(diff.modified).toBe('second')
  })

  it('branches and checkout accept the nested repository', async () => {
    gitIn(join(outer, 'spec'), 'git branch feature-inner')
    const all = await git.branches(project, true, 'spec')
    expect(all.branches).toContain('feature-inner')
    expect((await git.branches(project, true)).branches).not.toContain('feature-inner')
    expect((await git.checkout(project, 'feature-inner', false, undefined, 'spec')).ok).toBe(true)
    const head = execSync('git rev-parse --abbrev-ref HEAD', { cwd: join(outer, 'spec'), encoding: 'utf8' }).trim()
    expect(head).toBe('feature-inner')
    const mainHead = execSync('git rev-parse --abbrev-ref HEAD', { cwd: outer, encoding: 'utf8' }).trim()
    expect(mainHead).not.toBe('feature-inner')
  })

  it('cherry-pick routes to the nested repository', async () => {
    gitIn(join(outer, 'spec'), 'git checkout -q main')
    writeFileSync(join(outer, 'spec', 'cherry.txt'), 'cherry')
    gitIn(join(outer, 'spec'), 'git add .')
    gitIn(join(outer, 'spec'), 'git commit -q -m cherry-me')
    const hash = execSync('git rev-parse HEAD', { cwd: join(outer, 'spec'), encoding: 'utf8' }).trim()
    gitIn(join(outer, 'spec'), 'git checkout -q -b cherry-target main~1')
    expect((await git.cherryPick(project, hash, 'spec')).ok).toBe(true)
    const log = execSync('git log --oneline -n 1', { cwd: join(outer, 'spec'), encoding: 'utf8' })
    expect(log).toContain('cherry-me')
  })
})

describe('GitService without a root repository (repos only in child folders)', () => {
  let outer: string
  let project: ProjectEntry
  let svc: GitService

  function gitIn(dir: string, command: string): void {
    execSync(command, { cwd: dir, stdio: 'pipe' })
  }

  function makeRepo(dir: string, file: string, content: string): void {
    mkdirSync(dir, { recursive: true })
    gitIn(dir, 'git init -q -b main')
gitIn(dir, 'git config core.autocrlf false')
    gitIn(dir, 'git config user.email test@test')
    gitIn(dir, 'git config user.name test')
    writeFileSync(join(dir, file), content)
    gitIn(dir, 'git add .')
    gitIn(dir, 'git commit -q -m init')
  }

  beforeAll(() => {
    outer = mkdtempSync(join(tmpdir(), 'piwright-git-noroot-'))
    project = { kind: 'native', dir: outer }
    svc = new GitService(() => settings)
    makeRepo(join(outer, 'spec'), 'inner.txt', 'inner')
    makeRepo(join(outer, 'app'), 'main.ts', 'app')
    writeFileSync(join(outer, 'readme.txt'), 'not in any repo')
  }, 30_000)

  afterAll(() => {
    rmSync(outer, { recursive: true, force: true })
  })

  it('status fails at the project root and works for a child repository', async () => {
    const root = await svc.status(project)
    expect(root.ok).toBe(false)
    expect(root.error).toContain('not a git repository')
    writeFileSync(join(outer, 'spec', 'inner.txt'), 'changed')
    writeFileSync(join(outer, 'spec', 'new.txt'), 'new')
    const nested = await svc.status(project, 'spec')
    expect(nested.ok).toBe(true)
    const paths = nested.status?.entries.map((e) => [e.path, e.repoRoot])
    expect(paths).toContainEqual(['spec/inner.txt', join(outer, 'spec')])
    expect(paths).toContainEqual(['spec/new.txt', join(outer, 'spec')])
    expect(nested.status?.branch).toBe('main')
  })

  it('repos lists only the child repositories', async () => {
    const result = await svc.repos(project)
    expect(result.ok).toBe(true)
    expect(result.repos.map((r) => [r.rel, r.name]).sort()).toEqual([
      ['app', 'app'],
      ['spec', 'spec']
    ])
  })

  it('stage, fileDiff, discard and commit work against a child repository', async () => {
    expect((await svc.stage(project, ['spec/new.txt'])).ok).toBe(true)
    const diff = await svc.fileDiff(project, 'spec/inner.txt')
    expect(diff.ok).toBe(true)
    expect(diff.original).toBe('inner')
    expect(diff.modified).toBe('changed')
    // untracked удаляется с диска, tracked откатывается к HEAD
    expect((await svc.discard(project, ['spec/new.txt', 'spec/inner.txt'])).ok).toBe(true)
    const status = await svc.status(project, 'spec')
    expect(status.status?.entries.length).toBe(0)
    writeFileSync(join(outer, 'app', 'main.ts'), 'changed-app')
    expect((await svc.stage(project, ['app/main.ts'])).ok).toBe(true)
    expect((await svc.commit(project, 'app commit', false, 'app')).ok).toBe(true)
    const log = execSync('git log --oneline -n 1', { cwd: join(outer, 'app'), encoding: 'utf8' })
    expect(log).toContain('app commit')
  })

  it('pushPreview lists commits and tags; push sends tags only when asked', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'piwright-git-bare-'))
    const spec = join(outer, 'spec')
    try {
      gitIn(bare, 'git init -q --bare -b main')
      gitIn(spec, `git remote add origin "${bare}"`)
      gitIn(spec, 'git tag v-preview')
      const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: spec, encoding: 'utf8' }).trim()
      const before = await svc.pushPreview(project, branch, 'spec')
      expect(before.ok).toBe(true)
      expect(before.upstream).toBeNull()
      expect(before.commits.some((c) => c.subject === 'init')).toBe(true)
      expect(before.tags).toContainEqual(expect.objectContaining({ name: 'v-preview' }))
      expect((await svc.push(project, 'spec', ['not a tag'])).ok).toBe(false)
      expect((await svc.push(project, 'spec')).ok).toBe(true)
      expect(execSync('git ls-remote --tags origin', { cwd: spec, encoding: 'utf8' })).not.toContain('v-preview')
      const after = await svc.pushPreview(project, branch, 'spec')
      expect(after.ok).toBe(true)
      expect(after.commits.length).toBe(0)
      expect(after.tags.map((t) => t.name)).toEqual(['v-preview'])
      expect(after.upstream).toBe(`origin/${branch}`)
      const tip = execSync('git rev-parse HEAD', { cwd: spec, encoding: 'utf8' }).trim()
      expect((await svc.push(project, 'spec', [], true)).ok).toBe(false)
      expect((await svc.pushBranch(project, branch, true, 'spec', ['v-preview'], true)).ok).toBe(true)
      expect(execSync('git ls-remote --tags origin', { cwd: spec, encoding: 'utf8' })).toContain('refs/tags/v-preview')
      expect(execSync(`git rev-parse refs/heads/${branch}`, { cwd: bare, encoding: 'utf8' }).trim()).toBe(tip)
      const pushedTag = await svc.pushPreview(project, branch, 'spec')
      expect(pushedTag.commits.length).toBe(0)
      expect(pushedTag.tags.length).toBe(0)
      writeFileSync(join(spec, 'inner.txt'), 'pushed-tag')
      gitIn(spec, 'git add .')
      gitIn(spec, 'git commit -q -m tagged-followup')
      gitIn(spec, 'git tag v-follow')
      const again = await svc.pushPreview(project, branch, 'spec')
      expect(again.commits.map((c) => c.subject)).toEqual(['tagged-followup'])
      expect(again.tags.map((t) => t.name)).toEqual(['v-follow'])
      expect((await svc.push(project, 'spec', ['v-follow'])).ok).toBe(true)
      const remoteTags = execSync('git ls-remote --tags origin', { cwd: spec, encoding: 'utf8' })
      expect(remoteTags).toContain('refs/tags/v-follow')
      expect(remoteTags).toContain('refs/tags/v-preview')
    } finally {
      rmSync(bare, { recursive: true, force: true })
    }
  })

  it('generateCommitMessage reports no staged changes without a pi call', async () => {
    const result = await svc.generateCommitMessage(project, 'spec')
    expect(result.ok).toBe(false)
    expect(result.error).toBe('No staged changes')
  })

  it('branchSync and branches read the child repository', async () => {
    gitIn(join(outer, 'app'), 'git branch feature-app')
    const sync = await svc.branchSync(project, 'app')
    expect(sync.ok).toBe(true)
    expect(sync.branches.map((b) => b.name)).toContain('feature-app')
    expect((await svc.branches(project, false)).branches).toEqual([])
    expect((await svc.branches(project, false, 'app')).branches).toContain('feature-app')
  })
})

describe('GitService log filters and commit actions', () => {
  function revParse(ref = 'HEAD'): string {
    return execSync(`git rev-parse ${ref}`, { cwd: dir, encoding: 'utf8' }).trim()
  }

  function commitFile(name: string, content: string, message: string): void {
    writeFileSync(join(dir, name), content)
    run('git add .')
    run(`git commit -q -m "${message}"`)
  }

  it('log filters by message substring, case-insensitive', async () => {
    commitFile('needle.txt', 'x', 'UniqueNeedle in message')
    const result = await git.log(project, 0, { query: 'uniqueneedle' })
    expect(result.entries.length).toBe(1)
    expect(result.entries[0]?.subject).toContain('UniqueNeedle')
  })

  it('log resolves a hash prefix into the commit', async () => {
    const hash = revParse()
    const result = await git.log(project, 0, { query: hash.slice(0, 8) })
    expect(result.entries[0]?.hash).toBe(hash)
  })

  it('log with an unknown hash prefix returns grep results only', async () => {
    const result = await git.log(project, 0, { query: 'deadbeef' })
    expect(result.entries.every((e) => !e.hash.startsWith('deadbeef'))).toBe(true)
  })

  it('log filters by branch', async () => {
    run('git checkout -q -b filter-branch')
    run('git commit -q --allow-empty -m only-on-filter-branch')
    run('git checkout -q main')
    const filtered = await git.log(project, 0, { branch: 'filter-branch' })
    expect(filtered.entries[0]?.subject).toBe('only-on-filter-branch')
    const main = await git.log(project, 0, { branch: 'main' })
    expect(main.entries.some((e) => e.subject === 'only-on-filter-branch')).toBe(false)
  })

  it('log with all shows side branches and skips stash', async () => {
    run('git checkout -q -b side-branch')
    run('git commit -q --allow-empty -m only-on-side-branch')
    run('git checkout -q main')
    const headOnly = await git.log(project, 0)
    expect(headOnly.entries.some((e) => e.subject === 'only-on-side-branch')).toBe(false)
    const all = await git.log(project, 0, { all: true })
    expect(all.entries.some((e) => e.subject === 'only-on-side-branch')).toBe(true)
    writeFileSync(join(dir, 'a.txt'), 'stashed')
    run('git stash -q')
    const noStash = await git.log(project, 0, { all: true })
    expect(noStash.entries.some((e) => e.subject.startsWith('WIP on'))).toBe(false)
    run('git stash pop -q')
    run('git checkout -q -- a.txt')
  })

  it('branches with all includes remote-tracking refs', async () => {
    const all = await git.branches(project, true)
    expect(all.branches).toContain('origin/main')
    const local = await git.branches(project)
    expect(local.branches).not.toContain('origin/main')
  })

  it('log marks pushed and unpushed graph fragments', async () => {
    const savedBranch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: dir, encoding: 'utf8' }).trim()
    run('git checkout -q -b graph-color-feature')
    run('git commit -q --allow-empty -m graph-color-pushed')
    run('git push -q -u origin graph-color-feature')
    run('git commit -q --allow-empty -m graph-color-unpushed')
    run(`git checkout -q ${savedBranch}`)
    run('git commit -q --allow-empty -m graph-color-main-unpushed')
    const log = await git.log(project, 0, { all: true })
    const entryOf = (subject: string) => log.entries.find((e) => e.subject === subject)
    expect(entryOf('graph-color-pushed')?.graph).toEqual({ branch: 'graph-color-feature', pushed: true })
    expect(entryOf('graph-color-unpushed')?.graph).toEqual({ branch: 'graph-color-feature', pushed: false })
    expect(entryOf('graph-color-main-unpushed')?.graph).toEqual({ branch: savedBranch, pushed: false })
    expect(log.entries.find((e) => e.hash === revParse('origin/main'))?.graph).toBeUndefined()
  })

  it('cherry-pick copies a commit onto the current branch', async () => {
    run('git checkout -q -b cherry-src')
    writeFileSync(join(dir, 'cherry.txt'), 'picked')
    run('git add .')
    run('git commit -q -m cherry-me')
    const picked = revParse()
    run('git checkout -q main')
    writeFileSync(join(dir, 'main-move.txt'), 'm')
    run('git add .')
    run('git commit -q -m main-moved')
    expect((await git.cherryPick(project, picked)).ok).toBe(true)
    const log = await git.log(project)
    expect(log.entries[0]?.subject).toBe('cherry-me')
    expect(log.entries[0]?.hash).not.toBe(picked)
  })

  it('cherry-pick rejects an invalid hash', async () => {
    expect((await git.cherryPick(project, 'drop table;')).ok).toBe(false)
  })

  it('revert creates an inverse commit', async () => {
    commitFile('revert.txt', 'data', 'add-revert-file')
    const target = revParse()
    expect((await git.revertCommit(project, target)).ok).toBe(true)
    const log = await git.log(project)
    expect(log.entries[0]?.subject).toContain('Revert')
    expect(log.entries[0]?.subject).toContain('add-revert-file')
  })

  it('reset moves the branch with soft/mixed/hard modes', async () => {
    commitFile('r1.txt', '1', 'reset-base')
    const base = revParse()
    commitFile('r2.txt', '2', 'reset-target')
    const target = revParse()

    expect((await git.resetBranch(project, base, 'soft')).ok).toBe(true)
    let status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'r2.txt')).toMatchObject({ index: 'A' })

    expect((await git.resetBranch(project, base, 'mixed')).ok).toBe(true)
    status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'r2.txt')).toMatchObject({ index: '.', untracked: true })

    expect((await git.resetBranch(project, target, 'hard')).ok).toBe(true)
    status = await git.status(project)
    expect(status.status?.entries).toEqual([])
    expect(revParse()).toBe(target)
  })

  it('reset rejects an invalid mode and hash', async () => {
    expect((await git.resetBranch(project, 'zz', 'hard')).ok).toBe(false)
    expect((await git.resetBranch(project, revParse(), 'weird' as 'hard')).ok).toBe(false)
  })

  it('tagCreate makes a tag and rejects bad names', async () => {
    const head = revParse()
    expect((await git.tagCreate(project, 'v-test-tag', head)).ok).toBe(true)
    const tags = execSync('git tag --list', { cwd: dir, encoding: 'utf8' })
    expect(tags).toContain('v-test-tag')
    expect((await git.tagCreate(project, 'bad name', head)).ok).toBe(false)
    expect((await git.tagCreate(project, '-dash', head)).ok).toBe(false)
  })

  it('tagRename renames a lightweight tag to the same commit', async () => {
    const head = revParse()
    expect((await git.tagCreate(project, 'v-light', head)).ok).toBe(true)
    expect((await git.tagRename(project, 'v-light', 'v-light-new')).ok).toBe(true)
    const tags = execSync('git tag --list', { cwd: dir, encoding: 'utf8' }).trim().split('\n')
    expect(tags).toContain('v-light-new')
    expect(tags).not.toContain('v-light')
    expect(revParse('v-light-new')).toBe(revParse(head))
  })

  it('tagRename keeps annotated tag object and message', async () => {
    run('git tag -a -m keep-me v-ann')
    expect((await git.tagRename(project, 'v-ann', 'v-ann-new')).ok).toBe(true)
    expect(execSync('git cat-file -t v-ann-new', { cwd: dir, encoding: 'utf8' }).trim()).toBe('tag')
    expect(execSync('git cat-file -p v-ann-new', { cwd: dir, encoding: 'utf8' })).toContain('keep-me')
    const tags = execSync('git tag --list', { cwd: dir, encoding: 'utf8' }).trim().split('\n')
    expect(tags).toContain('v-ann-new')
    expect(tags).not.toContain('v-ann')
  })

  it('tagDelete removes the tag', async () => {
    const head = revParse()
    expect((await git.tagCreate(project, 'v-del', head)).ok).toBe(true)
    expect((await git.tagDelete(project, 'v-del')).ok).toBe(true)
    expect(execSync('git tag --list', { cwd: dir, encoding: 'utf8' }).trim().split('\n')).not.toContain('v-del')
  })

  it('tagRename and tagDelete reject bad names', async () => {
    const head = revParse()
    expect((await git.tagCreate(project, 'v-ok-a', head)).ok).toBe(true)
    expect((await git.tagCreate(project, 'v-ok-b', head)).ok).toBe(true)
    for (const bad of ['bad name', '-dash', '']) {
      expect((await git.tagRename(project, 'v-ok-a', bad)).ok).toBe(false)
      expect((await git.tagDelete(project, bad)).ok).toBe(false)
    }
    const tags = execSync('git tag --list', { cwd: dir, encoding: 'utf8' }).trim().split('\n')
    expect(tags).toContain('v-ok-a')
    expect(tags).toContain('v-ok-b')
  })

  it('tagRename onto an existing tag fails without touching either tag', async () => {
    const head = revParse()
    expect((await git.tagCreate(project, 'v-a', head)).ok).toBe(true)
    expect((await git.tagCreate(project, 'v-b', head)).ok).toBe(true)
    expect((await git.tagRename(project, 'v-a', 'v-b')).ok).toBe(false)
    const tags = execSync('git tag --list', { cwd: dir, encoding: 'utf8' }).trim().split('\n')
    expect(tags).toContain('v-a')
    expect(tags).toContain('v-b')
  })

  it('tagRename to the same name succeeds without git calls', async () => {
    const head = revParse()
    expect((await git.tagCreate(project, 'v-same', head)).ok).toBe(true)
    expect((await git.tagRename(project, 'v-same', 'v-same')).ok).toBe(true)
    expect(execSync('git tag --list', { cwd: dir, encoding: 'utf8' }).trim().split('\n')).toContain('v-same')
  })

  it('dropCommit removes a middle commit from the branch', async () => {
    commitFile('d1.txt', '1', 'drop-a')
    commitFile('d2.txt', '2', 'drop-b')
    const victim = revParse()
    commitFile('d3.txt', '3', 'drop-c')
    expect((await git.dropCommit(project, victim)).ok).toBe(true)
    const subjects = (await git.log(project, 0)).entries.slice(0, 3).map((e) => e.subject)
    expect(subjects).toContain('drop-c')
    expect(subjects).not.toContain('drop-b')
    expect(subjects).toContain('drop-a')
  }, 30_000)

  it('dropCommit refuses the root commit', async () => {
    const root = execSync('git rev-list --max-parents=0 HEAD', { cwd: dir, encoding: 'utf8' }).trim()
    expect((await git.dropCommit(project, root)).ok).toBe(false)
  })

  it('editCommitMessage amends HEAD without touching the index', async () => {
    writeFileSync(join(dir, 'staged.txt'), 's')
    run('git add .')
    const head = revParse()
    expect((await git.editCommitMessage(project, head, 'amended-head-message')).ok).toBe(true)
    const log = await git.log(project)
    expect(log.entries[0]?.subject).toBe('amended-head-message')
    const status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'staged.txt')).toMatchObject({ index: 'A' })
    run('git reset -q')
    rmSync(join(dir, 'staged.txt'), { force: true })
  })

  it('editCommitMessage rejects an empty message', async () => {
    expect((await git.editCommitMessage(project, revParse(), '   ')).ok).toBe(false)
  })

  it('editCommitMessage rewords a non-HEAD commit via rebase', async () => {
    commitFile('w1.txt', '1', 'reword-base')
    const base = revParse()
    commitFile('w2.txt', '2', 'reword-top')
    expect((await git.editCommitMessage(project, base, 'reworded-base')).ok).toBe(true)
    const subjects = (await git.log(project, 0)).entries.slice(0, 2).map((e) => e.subject)
    expect(subjects).toEqual(['reword-top', 'reworded-base'])
  }, 30_000)

  it('squashInto merges a commit into its parent with a new message', async () => {
    commitFile('s1.txt', '1', 'squash-parent')
    commitFile('s2.txt', '2', 'squash-child')
    const child = revParse()
    expect((await git.squashInto(project, child, 'squashed-combined')).ok).toBe(true)
    const subjects = (await git.log(project, 0)).entries.slice(0, 2).map((e) => e.subject)
    expect(subjects[0]).toBe('squashed-combined')
    expect(subjects).not.toContain('squash-parent')
    expect(subjects).not.toContain('squash-child')
  }, 30_000)

  it('squashInto refuses the root commit', async () => {
    const root = execSync('git rev-list --max-parents=0 HEAD', { cwd: dir, encoding: 'utf8' }).trim()
    expect((await git.squashInto(project, root, 'x')).ok).toBe(false)
  })

  it('fetch picks up remote commits into behind', async () => {
    const clone = mkdtempSync(join(tmpdir(), 'piwright-git-clone-'))
    try {
      execSync(`git clone -q "${remote}" "${clone}"`, { stdio: 'pipe' })
      execSync('git config user.email test@test', { cwd: clone, stdio: 'pipe' })
      execSync('git config user.name test', { cwd: clone, stdio: 'pipe' })
      writeFileSync(join(clone, 'remote.txt'), 'x')
      execSync('git add .', { cwd: clone, stdio: 'pipe' })
      execSync('git commit -q -m from-clone', { cwd: clone, stdio: 'pipe' })
      execSync('git push -q origin main', { cwd: clone, stdio: 'pipe' })
      const before = await git.status(project)
      expect(before.status?.behind).toBe(0)
      expect((await git.fetch(project)).ok).toBe(true)
      const after = await git.status(project)
      expect(after.status?.behind).toBe(1)
    } finally {
      rmSync(clone, { recursive: true, force: true })
    }
  })

  it('branchSync reports upstream, ahead and behind per branch', async () => {
    // ветка на origin/main^ — строго позади upstream на 1 коммит (история main переписана
    // предыдущими тестами — от неё счётчики не контролируются)
    run('git branch sync-behind origin/main~1')
    run('git config branch.sync-behind.remote origin')
    run('git config branch.sync-behind.merge refs/heads/main')
    let sync = await git.branchSync(project)
    expect(sync.ok).toBe(true)
    expect(sync.branches.find((b) => b.name === 'sync-behind')).toMatchObject({ upstream: 'origin/main', ahead: 0, behind: 1, gone: false })

    // ветка без upstream — нулевые счётчики
    run('git branch sync-free')
    sync = await git.branchSync(project)
    expect(sync.branches.find((b) => b.name === 'sync-free')).toMatchObject({ upstream: null, ahead: 0, behind: 0, gone: false })

    // upstream задан через config, но ветки на remote нет — gone
    run('git branch ghost')
    run('git config branch.ghost.remote origin')
    run('git config branch.ghost.merge refs/heads/ghost')
    sync = await git.branchSync(project)
    expect(sync.branches.find((b) => b.name === 'ghost')).toMatchObject({ upstream: 'origin/ghost', gone: true })

    run('git branch -D sync-behind sync-free ghost')
  })

  it('pushBranch creates upstream when missing and pushes the current branch', async () => {
    run('git checkout -q -b sync-a origin/main')
    run('git branch --unset-upstream')
    writeFileSync(join(dir, 'sync-a.txt'), 'x')
    run('git add .')
    run('git commit -q -m sync-a-local-1')
    run('git tag sync-a-tag')
    const preview = await git.pushPreview(project, 'sync-a')
    expect(preview.ok).toBe(true)
    expect(preview.upstream).toBeNull()
    expect(preview.commits.map((c) => c.subject)).toEqual(['sync-a-local-1'])
    expect(preview.tags.map((t) => t.name)).toEqual(['sync-a-tag'])
    expect((await git.pushBranch(project, 'sync-a', false, undefined, ['sync-a-tag'])).ok).toBe(true)
    expect(execSync('git ls-remote --tags origin', { cwd: dir, encoding: 'utf8' })).toContain('refs/tags/sync-a-tag')
    let sync = await git.branchSync(project)
    expect(sync.branches.find((b) => b.name === 'sync-a')).toMatchObject({ upstream: 'origin/sync-a', ahead: 0 })

    writeFileSync(join(dir, 'sync-a.txt'), 'y')
    run('git add .')
    run('git commit -q -m sync-a-local-2')
    const mid = await git.pushPreview(project, 'sync-a')
    expect(mid.commits.map((c) => c.subject)).toEqual(['sync-a-local-2'])
    expect(mid.tags.length).toBe(0)
    sync = await git.branchSync(project)
    expect(sync.branches.find((b) => b.name === 'sync-a')?.ahead).toBe(1)
    expect((await git.pushBranch(project, 'sync-a', true, undefined, ['sync-a-tag'])).ok).toBe(true)
    expect(execSync('git ls-remote --tags origin', { cwd: dir, encoding: 'utf8' })).toContain('refs/tags/sync-a-tag')
    sync = await git.branchSync(project)
    expect(sync.branches.find((b) => b.name === 'sync-a')?.ahead).toBe(0)
  })

  it('pushBranch pushes a non-current branch', async () => {
    run('git checkout -q sync-a')
    writeFileSync(join(dir, 'sync-a.txt'), 'z')
    run('git add .')
    run('git commit -q -m sync-a-local-3')
    run('git checkout -q main')
    const preview = await git.pushPreview(project, 'sync-a')
    expect(preview.commits.map((c) => c.subject)).toContain('sync-a-local-3')
    expect((await git.pushBranch(project, 'sync-a', false)).ok).toBe(true)
    const sync = await git.branchSync(project)
    expect(sync.branches.find((b) => b.name === 'sync-a')?.ahead).toBe(0)
    run('git branch -D sync-a')
  })

  it('pullBranch fast-forwards a non-current branch from its upstream', async () => {
    // ветка строго позади upstream (origin/main^) — иначе ff невозможен
    run('git branch stale origin/main~1')
    run('git config branch.stale.remote origin')
    run('git config branch.stale.merge refs/heads/main')
    let sync = await git.branchSync(project)
    expect(sync.branches.find((b) => b.name === 'stale')).toMatchObject({ upstream: 'origin/main', behind: 1 })
    expect((await git.pullBranch(project, 'stale', 'ff')).ok).toBe(true)
    sync = await git.branchSync(project)
    expect(sync.branches.find((b) => b.name === 'stale')).toMatchObject({ behind: 0 })
    expect(execSync('git rev-parse stale', { cwd: dir, encoding: 'utf8' }).trim()).toBe(
      execSync('git rev-parse origin/main', { cwd: dir, encoding: 'utf8' }).trim()
    )
    run('git branch -D stale')
  })

  it('pullBranch rebases and merges the current branch', async () => {
    const clone = mkdtempSync(join(tmpdir(), 'piwright-git-clone-'))
    try {
      execSync(`git clone -q "${remote}" "${clone}"`, { stdio: 'pipe' })
      execSync('git config user.email test@test', { cwd: clone, stdio: 'pipe' })
      execSync('git config user.name test', { cwd: clone, stdio: 'pipe' })

      // ветка от origin/main с upstream; расходимся: локальный коммит + коммит из клона
      run('git checkout -q -b rb origin/main')
      run('git config branch.rb.remote origin')
      run('git config branch.rb.merge refs/heads/main')
      writeFileSync(join(dir, 'diverge.txt'), 'local')
      run('git add .')
      run('git commit -q -m diverge-local')
      writeFileSync(join(clone, 'diverge-remote.txt'), 'remote')
      execSync('git add .', { cwd: clone, stdio: 'pipe' })
      execSync('git commit -q -m diverge-remote', { cwd: clone, stdio: 'pipe' })
      execSync('git push -q origin main', { cwd: clone, stdio: 'pipe' })
      run('git fetch -q')
      let sync = await git.branchSync(project)
      expect(sync.branches.find((b) => b.name === 'rb')).toMatchObject({ ahead: 1, behind: 1 })

      expect((await git.pullBranch(project, 'rb', 'rebase')).ok).toBe(true)
      sync = await git.branchSync(project)
      expect(sync.branches.find((b) => b.name === 'rb')).toMatchObject({ ahead: 1, behind: 0 })
      run('git push -q origin rb')

      // расходимся ещё раз — merge создаёт merge-коммит
      writeFileSync(join(dir, 'diverge2.txt'), 'local')
      run('git add .')
      run('git commit -q -m diverge2-local')
      writeFileSync(join(clone, 'diverge2-remote.txt'), 'remote')
      execSync('git add .', { cwd: clone, stdio: 'pipe' })
      execSync('git commit -q -m diverge2-remote', { cwd: clone, stdio: 'pipe' })
      execSync('git push -q origin main', { cwd: clone, stdio: 'pipe' })
      run('git fetch -q')
      expect((await git.pullBranch(project, 'rb', 'merge')).ok).toBe(true)
      sync = await git.branchSync(project)
      expect(sync.branches.find((b) => b.name === 'rb')).toMatchObject({ ahead: 3, behind: 0 })
    } finally {
      rmSync(clone, { recursive: true, force: true })
      run('git checkout -q main')
      run('git branch -D rb')
    }
  }, 30_000)

  it('conflictState is none on a clean repository', async () => {
    run('git checkout -q main')
    run('git reset -q --hard')
    run('git clean -qfd')
    expect(await git.conflictState(project)).toMatchObject({ ok: true, state: 'none', repoRoot: null })
  })

  it('merge conflict: detect, resolve ours, continue', async () => {
    run('git checkout -q main')
    run('git reset -q --hard origin/main')
    run('git clean -qfd')
    run('git checkout -q -b mc-side')
    writeFileSync(join(dir, 'a.txt'), 'side')
    run('git add .')
    run('git commit -q -m mc-side')
    run('git checkout -q main')
    writeFileSync(join(dir, 'a.txt'), 'main')
    run('git add .')
    run('git commit -q -m mc-main')
    runAllowFail('git merge --no-edit mc-side')
    expect((await git.conflictState(project)).state).toBe('merge')
    const status = await git.status(project)
    expect(status.status?.entries.find((e) => e.path === 'a.txt')).toMatchObject({ index: 'U', worktree: 'U' })
    expect((await git.conflictResolve(project, 'a.txt', 'ours')).ok).toBe(true)
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('main')
    // ours при merge совпадает с HEAD — запись исчезает из статуса; разрешённость — отсутствие unmerged-стадий
    const staged = await git.status(project)
    expect(staged.status?.entries.find((e) => e.path === 'a.txt')).toBeUndefined()
    expect(execSync('git ls-files -u', { cwd: dir, encoding: 'utf8' }).trim()).toBe('')
    expect((await git.conflictContinue(project)).ok).toBe(true)
    expect((await git.conflictState(project)).state).toBe('none')
    run('git reset -q --hard origin/main')
    run('git branch -D mc-side')
  })

  it('rebase conflict: detect, resolve theirs, continue; abort rolls back', async () => {
    runAllowFail('git rebase --abort')
    runAllowFail('git merge --abort')
    run('git checkout -q main')
    run('git reset -q --hard')
    run('git clean -qfd')
    run('git checkout -q -b rb-base')
    writeFileSync(join(dir, 'rb.txt'), 'base')
    run('git add .')
    run('git commit -q -m rb-base')
    run('git checkout -q -b rb-topic')
    writeFileSync(join(dir, 'rb.txt'), 'topic')
    run('git add .')
    run('git commit -q -m rb-topic')
    run('git checkout -q rb-base')
    writeFileSync(join(dir, 'rb.txt'), 'base2')
    run('git add .')
    run('git commit -q -m rb-base2')
    run('git checkout -q rb-topic')
    expect((await git.rebaseBranch(project, 'rb-base')).ok).toBe(false)
    expect((await git.conflictState(project)).state).toBe('rebase')
    // во время rebase theirs — replayed-коммит ветки (rb-topic), ours — upstream (rb-base)
    expect((await git.conflictResolve(project, 'rb.txt', 'theirs')).ok).toBe(true)
    expect(readFileSync(join(dir, 'rb.txt'), 'utf8')).toBe('topic')
    expect((await git.conflictContinue(project)).ok).toBe(true)
    expect((await git.conflictState(project)).state).toBe('none')
    const log = await git.log(project, 0, { branch: 'rb-topic' })
    expect(log.entries.some((e) => e.subject === 'rb-base2')).toBe(true)

    // abort: новый конфликт откатывает rebase целиком
    writeFileSync(join(dir, 'rb.txt'), 'topic3')
    run('git add .')
    run('git commit -q -m rb-topic3')
    run('git checkout -q rb-base')
    writeFileSync(join(dir, 'rb.txt'), 'base3')
    run('git add .')
    run('git commit -q -m rb-base3')
    run('git checkout -q rb-topic')
    runAllowFail('git rebase rb-base')
    expect((await git.conflictState(project)).state).toBe('rebase')
    expect((await git.conflictAbort(project)).ok).toBe(true)
    expect((await git.conflictState(project)).state).toBe('none')
    expect(readFileSync(join(dir, 'rb.txt'), 'utf8')).toBe('topic3')
    run('git checkout -q main')
    run('git branch -D rb-base rb-topic')
  })

  it('checkoutAndRebase checks out the branch and rebases it onto the target', async () => {
    runAllowFail('git rebase --abort')
    runAllowFail('git merge --abort')
    run('git checkout -q main')
    run('git reset -q --hard')
    run('git clean -qfd')
    run('git checkout -q -b cr-topic')
    writeFileSync(join(dir, 'cr.txt'), 'topic')
    run('git add .')
    run('git commit -q -m cr-topic')
    run('git checkout -q main')
    writeFileSync(join(dir, 'cr-main.txt'), 'main')
    run('git add .')
    run('git commit -q -m cr-main')
    expect((await git.checkoutAndRebase(project, 'cr-topic', 'main')).ok).toBe(true)
    expect(execSync('git rev-parse --abbrev-ref HEAD', { cwd: dir, encoding: 'utf8' }).trim()).toBe('cr-topic')
    const log = await git.log(project, 0, { branch: 'cr-topic' })
    expect(log.entries.some((e) => e.subject === 'cr-main')).toBe(true)
    run('git checkout -q main')
    run('git branch -D cr-topic')
  })

  it('rebaseBranch rejects invalid branch names', async () => {
    expect((await git.rebaseBranch(project, '')).ok).toBe(false)
    expect((await git.rebaseBranch(project, 'a b')).ok).toBe(false)
  })
})

describe('pushPreview without upstream', () => {
  const created: string[] = []

  function gitAt(cwd: string, command: string): void {
    execSync(command, { cwd, stdio: 'pipe' })
  }

  function initRepo(): { dir: string; project: ProjectEntry } {
    const repoDir = mkdtempSync(join(tmpdir(), 'piwright-push-preview-'))
    created.push(repoDir)
    gitAt(repoDir, 'git init -q -b main')
    gitAt(repoDir, 'git config user.email test@test')
    gitAt(repoDir, 'git config user.name test')
    gitAt(repoDir, 'git config core.autocrlf false')
    writeFileSync(join(repoDir, 'a.txt'), 'v1')
    gitAt(repoDir, 'git add .')
    gitAt(repoDir, 'git commit -q -m init')
    return { dir: repoDir, project: { kind: 'native', dir: repoDir } }
  }

  function commitEmpty(cwd: string, message: string): void {
    gitAt(cwd, `git commit -q --allow-empty -m "${message}"`)
  }

  afterAll(() => {
    for (const path of created) rmSync(path, { recursive: true, force: true })
  })

  it('hides commits already on any origin branch', async () => {
    const { dir: repoDir, project: entry } = initRepo()
    const bare = mkdtempSync(join(tmpdir(), 'piwright-push-preview-bare-'))
    created.push(bare)
    gitAt(bare, 'git init -q --bare -b main')
    gitAt(repoDir, `git remote add origin "${bare}"`)
    gitAt(repoDir, 'git push -q -u origin main')
    gitAt(repoDir, 'git checkout -q -b other')
    commitEmpty(repoDir, 'on-other')
    gitAt(repoDir, 'git push -q -u origin other')
    gitAt(repoDir, 'git checkout -q -b feature other')
    commitEmpty(repoDir, 'feature-only')
    const preview = await git.pushPreview(entry, 'feature')
    expect(preview.ok).toBe(true)
    expect(preview.upstream).toBeNull()
    expect(preview.commits.map((c) => c.subject)).toEqual(['feature-only'])
    expect(preview.commitCount).toBe(1)
  })

  it('uses the closest local branch when origin has no remote-tracking refs', async () => {
    const { dir: repoDir, project: entry } = initRepo()
    gitAt(repoDir, 'git checkout -q -b parent')
    commitEmpty(repoDir, 'parent-only')
    gitAt(repoDir, 'git checkout -q -b feature')
    commitEmpty(repoDir, 'feature-1')
    commitEmpty(repoDir, 'feature-2')
    gitAt(repoDir, 'git checkout -q main')
    gitAt(repoDir, 'git checkout -q -b other')
    commitEmpty(repoDir, 'other-1')
    commitEmpty(repoDir, 'other-2')
    const preview = await git.pushPreview(entry, 'feature')
    expect(preview.ok).toBe(true)
    expect(preview.upstream).toBeNull()
    expect(preview.commits.map((c) => c.subject)).toEqual(['feature-2', 'feature-1'])
  })

  it('keeps the whole history of a lone branch', async () => {
    const { dir: repoDir, project: entry } = initRepo()
    commitEmpty(repoDir, 'second')
    const preview = await git.pushPreview(entry, 'main')
    expect(preview.upstream).toBeNull()
    expect(preview.commits.map((c) => c.subject)).toEqual(['second', 'init'])
  })

  it('keeps @{u}..branch once an upstream exists', async () => {
    const { dir: repoDir, project: entry } = initRepo()
    const bare = mkdtempSync(join(tmpdir(), 'piwright-push-preview-bare-'))
    created.push(bare)
    gitAt(bare, 'git init -q --bare -b main')
    gitAt(repoDir, `git remote add origin "${bare}"`)
    gitAt(repoDir, 'git push -q -u origin main')
    commitEmpty(repoDir, 'ahead')
    const preview = await git.pushPreview(entry, 'main')
    expect(preview.upstream).toBe('origin/main')
    expect(preview.commits.map((c) => c.subject)).toEqual(['ahead'])
  })

  it('returns no commits for a new branch that matches origin', async () => {
    const { dir: repoDir, project: entry } = initRepo()
    const bare = mkdtempSync(join(tmpdir(), 'piwright-push-preview-bare-'))
    created.push(bare)
    gitAt(bare, 'git init -q --bare -b main')
    gitAt(repoDir, `git remote add origin "${bare}"`)
    gitAt(repoDir, 'git push -q -u origin main')
    gitAt(repoDir, 'git checkout -q -b empty')
    const preview = await git.pushPreview(entry, 'empty')
    expect(preview.ok).toBe(true)
    expect(preview.upstream).toBeNull()
    expect(preview.commits).toEqual([])
    expect(preview.commitCount).toBe(0)
  })
})
