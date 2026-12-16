/** GitService: git CLI на стороне бэкенда проекта. native — spawn git с cwd проекта;
 *  wsl — `wsl.exe -d <distro> --cd <wslCwd> --exec bash -lic 'git …'` (порт схемы спавна
 *  `exec/WslShell.kt`). Сообщение коммита генерирует одноразовый `PiConnection` с
 *  `--no-session` (файл сессии не создаётся, история не засоряется). */
import { randomUUID } from 'node:crypto'
import { readdir, stat, writeFile, unlink } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type {
  GitBranchSync,
  GitBranchSyncResult,
  GitBranchesResult,
  GitCheckoutMode,
  GitCommitFileDiffResult,
  GitCommitFilesResult,
  GitConflictStateResult,
  GitFileDiffResult,
  GitFileEntry,
  GitFirstCommitSubjectResult,
  GitLogEntry,
  GitLogFilter,
  GitLogResult,
  GitMessageResult,
  GitOpResult,
  GitPushCommit,
  GitPushPreviewResult,
  GitPushTag,
  GitRepoInfo,
  GitReposResult,
  GitStatusResult,
  ProjectEntry,
  Settings,
  SshServerEntry,
  WorktreeCreateResult,
  WorktreeRemoveResult
} from '../../shared/ipc-contracts'
import { PiConnection } from '../pi/connection'
import { branchArg, firstCommitSubject } from '../../shared/gitlab-mr'
import { classifyCommitGraph } from '../../shared/git-log-color'
import { obj, str } from '../pi/event-translator'
import { createPiBackend } from '../pi/backends/factory'
import { buildBashCommand, buildWslSpawnArgs, buildWslUncPath, shellQuote, stripWslUncPrefix } from '../pi/backends/shell'
import { listWslDistros, wslPathFor } from '../pi/backends/wsl'
import { getSshService } from '../ssh/ssh-service'
import { getProjectFs } from '../fs/project-fs'
import { buildCommitPrompt, cleanCommitMessage } from './commit-message'
import { parseLogRich, parseNameStatus, parseStatusOutput } from './porcelain'
import {
  hasWorktreeNamed,
  isUncommittedChangesError,
  splitWorktreeHostDir,
  validateWorktreeName,
  worktreeBranchFor,
  worktreePathFor
} from '../../shared/worktree'
import { errorMessage } from '../../shared/errors'

const GIT_TIMEOUT_MS = 30_000
const CHECKPOINT_TIMEOUT_MS = 60_000
const PUSH_TIMEOUT_MS = 120_000
const FETCH_TIMEOUT_MS = 120_000
const GEN_TIMEOUT_MS = 240_000
export const GIT_LOG_PAGE_SIZE = 50
const BINARY_PLACEHOLDER = '(binary file)'
const HASH_RE = /^[0-9a-f]{4,40}$/i
const RESET_MODES = new Set(['soft', 'mixed', 'hard'])

interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

function errorOf(result: ExecResult, args: string[]): string {
  const stderr = result.stderr.trim()
  if (stderr.length > 0) return stderr.split('\n').slice(-10).join('\n')
  const stdout = result.stdout.trim()
  if (stdout.length > 0) return stdout.split('\n').slice(-10).join('\n')
  return `git ${args[0] ?? ''} exited with code ${result.code}`
}

const OK: GitOpResult = { ok: true, error: null }

function isSafeTagName(name: string): boolean {
  if (name.length === 0 || name.length > 250) return false
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) return false
  if (name.includes('..') || name.includes('@{') || name.includes('//') || name.endsWith('.lock')) return false
  if (/[\s~^:?*\[\\]/.test(name)) return false
  return name.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
}

function tagRefspecs(tags: string[]): string[] | { error: string } {
  const specs: string[] = []
  const seen = new Set<string>()
  for (const raw of tags) {
    const name = raw.trim()
    if (!isSafeTagName(name)) return { error: `Invalid tag name: ${name}` }
    if (seen.has(name)) continue
    seen.add(name)
    specs.push(`refs/tags/${name}:refs/tags/${name}`)
  }
  return specs
}

function forceArgs(forceWithLease: boolean, leaf: string, scopeToLeaf: boolean): string[] {
  if (!forceWithLease) return []
  if (!scopeToLeaf) return ['--force-with-lease']
  return [`--force-with-lease=refs/heads/${leaf}`]
}

function branchRank(name: string): number {
  if (name === 'main') return 0
  if (name === 'master') return 1
  return 2
}

function remoteName(upstream: string): string {
  const slash = upstream.indexOf('/')
  return slash > 0 ? upstream.slice(0, slash) : 'origin'
}

function remoteTagNames(stdout: string): Set<string> {
  const names = new Set<string>()
  for (const line of stdout.split('\n')) {
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    let ref = line.slice(tab + 1).trim()
    if (ref.endsWith('^{}')) ref = ref.slice(0, -3)
    if (ref.startsWith('refs/tags/')) names.add(ref.slice('refs/tags/'.length))
  }
  return names
}

function parsePushTags(stdout: string): GitPushTag[] {
  const tags: GitPushTag[] = []
  const seen = new Set<string>()
  for (const record of stdout.split('\x1e')) {
    const trimmed = record.trim()
    if (trimmed.length === 0) continue
    const [hashRaw, deco = ''] = trimmed.split('\x1f')
    const hash = hashRaw?.trim() ?? ''
    if (hash.length === 0) continue
    for (const match of deco.matchAll(/(?:^|,\s*)tag:\s*([^,]+)/g)) {
      const name = match[1]?.trim() ?? ''
      if (name.length === 0 || seen.has(name)) continue
      seen.add(name)
      tags.push({ name, hash })
    }
  }
  return tags
}

/** Результат синка worktree-ветки с базовой (worktreeMergeBase). */
export interface WorktreeSyncResult {
  ok: boolean
  error: string | null
}

export interface CheckpointCaptureResult {
  ok: boolean
  error: string | null
  sha: string | null
}

export class GitService {
  constructor(private readonly getSettings: () => Settings) {}

  /** Прогон git на стороне бэкенда: native — прямой spawn, wsl — bash -lic внутри дистрибутива,
   *  ssh — exec-канал SshService. cwd — рабочий каталог git (по умолчанию каталог проекта;
   *  вложенные репо — их подкаталог). */
  private async exec(
    project: ProjectEntry,
    args: string[],
    timeoutMs: number,
    cwd = project.dir,
    env?: NodeJS.ProcessEnv
  ): Promise<ExecResult> {
    const settings = this.getSettings()
    if (project.kind === 'ssh') {
      const server = settings.sshServers.find((s) => s.id === project.serverId)
      if (server === undefined) throw new Error('SSH server for this project is missing. Check settings.')
      const result = await getSshService().exec(server, buildBashCommand('git', args), {
        cwd,
        env:
          env === undefined
            ? null
            : Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
        timeoutMs
      })
      if (result.timedOut) {
        return { code: -1, stdout: result.stdout, stderr: `git ${args[0] ?? ''} timed out after ${Math.round(timeoutMs / 1000)}s` }
      }
      return { code: result.code ?? -1, stdout: result.stdout, stderr: result.stderr }
    }
    let child: ChildProcess
    if (project.kind === 'native') {
      child = spawn('git', args, {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: env === undefined ? undefined : { ...process.env, ...env }
      })
    } else {
      const distro = settings.wslDistro.trim() || (await listWslDistros())[0]
      if (distro === undefined) throw new Error('No WSL distro available. Set it in settings.')
      const wslCwd = await wslPathFor(distro, cwd)
      // wsl.exe --exec не принимает --env: переменные подставляются префиксом KEY='value' в bash-команду.
      const envPrefix =
        env === undefined
          ? ''
          : Object.entries(env)
              .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
              .map(([key, value]) => `${key}=${shellQuote(value)}`)
              .join(' ') + ' '
      child = spawn('wsl.exe', buildWslSpawnArgs(distro, wslCwd, envPrefix + buildBashCommand('git', args)), {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    }
    return await new Promise<ExecResult>((resolve, reject) => {
      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          reject(new Error(`git ${args[0] ?? ''} timed out after ${Math.round(timeoutMs / 1000)}s`))
          child.kill()
        }
      }, timeoutMs)
      timer.unref()
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('error', (err: Error) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(err)
        }
      })
      child.on('close', (code) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve({ code: code ?? -1, stdout, stderr })
        }
      })
    })
  }

  private async run(
    project: ProjectEntry,
    args: string[],
    timeoutMs = GIT_TIMEOUT_MS,
    cwd?: string,
    env?: NodeJS.ProcessEnv
  ): Promise<ExecResult> {
    try {
      return await this.exec(project, args, timeoutMs, cwd, env)
    } catch (err) {
      return { code: -1, stdout: '', stderr: errorMessage(err) }
    }
  }

  /** Прямые подкаталоги проекта со своим .git-КАТАЛОГОМ — вложенные репозитории (баг 8).
   *  .git-файл — submodule, его внешний git и так показывает сам. */
  private async nestedRepos(project: ProjectEntry): Promise<string[]> {
    let children
    try {
      children = await readdir(project.dir, { withFileTypes: true })
    } catch {
      return []
    }
    const names: string[] = []
    for (const child of children) {
      if (!child.isDirectory() || child.name.startsWith('.')) continue
      try {
        if ((await stat(join(project.dir, child.name, '.git'))).isDirectory()) names.push(child.name)
      } catch {
        // нет .git — не репозиторий
      }
    }
    return names
  }

  /** Корень проекта — репозиторий? .git-каталог или .git-файл (worktree). */
  private async isRootRepo(project: ProjectEntry): Promise<boolean> {
    try {
      await stat(join(project.dir, '.git'))
      return true
    } catch {
      return false
    }
  }

  /** Разложить пути по репозиториям: путь с префиксом вложенного репо уходит в его каталог. */
  private async groupByRepo(project: ProjectEntry, paths: string[]): Promise<Map<string, string[]>> {
    const nested = await this.nestedRepos(project)
    const groups = new Map<string, string[]>()
    for (const path of paths) {
      const name = nested.find((n) => path.startsWith(`${n}/`))
      const dir = name !== undefined ? join(project.dir, name) : project.dir
      const rel = name !== undefined ? path.slice(name.length + 1) : path
      const group = groups.get(dir)
      if (group === undefined) groups.set(dir, [rel])
      else group.push(rel)
    }
    return groups
  }

  /** Каталог git-команды: '' / undefined — корень проекта, иначе подкаталог вложенного репо
   *  (валидация сегмента — на границе IPC, parseRepo в register.ts). */
  private repoCwd(project: ProjectEntry, repo?: string): string {
    if (repo === undefined || repo.length === 0) return project.dir
    return join(project.dir, repo)
  }

  /** Репозитории проекта: сам проект (только если корень — репозиторий) плюс вложенные;
   *  name — подпись для селектора репозиториев и фильтра истории. */
  async repos(project: ProjectEntry): Promise<GitReposResult> {
    const base = project.dir.split(/[\\/]/).filter((p) => p.length > 0).pop() ?? project.dir
    const repos: GitRepoInfo[] = (await this.isRootRepo(project)) ? [{ rel: '', name: base }] : []
    for (const name of await this.nestedRepos(project)) repos.push({ rel: name, name })
    return { ok: true, error: null, repos }
  }

  /** Статус ОДНОГО репозитория (селектор в панели/шапке): '' — корень проекта, иначе вложенный.
   *  Пути записей всегда от корня проекта (у вложенного — с префиксом имени, repoRoot задан) —
   *  stage/discard/fileDiff роутятся по ним без изменений. Каталоги вложенных репо в статусе
   *  корня (untracked `? spec/`) убираются — у каждого репо свой статус по выбору селектора. */
  async status(project: ProjectEntry, repo?: string): Promise<GitStatusResult> {
    const cwd = this.repoCwd(project, repo)
    const result = await this.run(project, ['status', '--porcelain=v2', '--branch', '-uall'], GIT_TIMEOUT_MS, cwd)
    if (result.code !== 0) return { ok: false, error: errorOf(result, ['status']), status: null }
    const status = parseStatusOutput(result.stdout)
    const nested = await this.nestedRepos(project)
    status.entries = status.entries.filter((e) => {
      const p = e.path.endsWith('/') ? e.path.slice(0, -1) : e.path
      return !nested.includes(p)
    })
    if (repo !== undefined && repo.length > 0) {
      const dir = join(project.dir, repo)
      for (const entry of status.entries) {
        entry.path = `${repo}/${entry.path}`
        if (entry.origPath !== null) entry.origPath = `${repo}/${entry.origPath}`
        entry.repoRoot = dir
      }
    }
    return { ok: true, error: null, status }
  }

  /** Содержимое HEAD-версии файла; untracked/новых файлов в HEAD нет — пусто. */
  async headFile(project: ProjectEntry, path: string, repoDir = project.dir): Promise<string> {
    const result = await this.run(project, ['show', `HEAD:${path}`], GIT_TIMEOUT_MS, repoDir)
    return result.code === 0 ? result.stdout : ''
  }

  /** Файл на диске (хост-путь: Windows-каталог/UNC WSL или SFTP для ssh); удалён — пусто. */
  private async diskFile(project: ProjectEntry, repoDir: string, path: string): Promise<string> {
    try {
      const pfs = getProjectFs(project, this.getSettings())
      return await pfs.readText(pfs.join(repoDir, ...path.split('/')))
    } catch {
      return ''
    }
  }

  async fileDiff(project: ProjectEntry, path: string): Promise<GitFileDiffResult> {
    // Репозиторий файла — по префиксу пути (вложенный) или корень; статус именно этого репо.
    const nested = await this.nestedRepos(project)
    const repo = nested.find((n) => path.startsWith(`${n}/`))
    const status = await this.status(project, repo)
    if (!status.ok || status.status === null) return { ok: false, error: status.error, original: '', modified: '' }
    const entry = status.status.entries.find((e) => e.path === path)
    const repoDir = entry?.repoRoot ?? project.dir
    // У вложенного репо первый сегмент пути — имя подкаталога, внутри репо путь короче.
    const rel = repo !== undefined ? path.slice(path.indexOf('/') + 1) : path
    const original = entry !== undefined && (entry.untracked || entry.index === 'A') ? '' : await this.headFile(project, rel, repoDir)
    const modified = await this.diskFile(project, repoDir, rel)
    const clean = (text: string): string => (text.includes('\0') ? BINARY_PLACEHOLDER : text)
    return { ok: true, error: null, original: clean(original), modified: clean(modified) }
  }

  async stage(project: ProjectEntry, paths: string[]): Promise<GitOpResult> {
    if (paths.length === 0) return { ok: false, error: 'No files to stage' }
    for (const [dir, rels] of await this.groupByRepo(project, paths)) {
      const result = await this.run(project, ['add', '--', ...rels], GIT_TIMEOUT_MS, dir)
      if (result.code !== 0) return { ok: false, error: errorOf(result, ['add']) }
    }
    return OK
  }

  async unstage(project: ProjectEntry, paths: string[]): Promise<GitOpResult> {
    if (paths.length === 0) return { ok: false, error: 'No files to unstage' }
    for (const [dir, rels] of await this.groupByRepo(project, paths)) {
      const result = await this.run(project, ['restore', '--staged', '--', ...rels], GIT_TIMEOUT_MS, dir)
      if (result.code !== 0) return { ok: false, error: errorOf(result, ['restore']) }
    }
    return OK
  }

  /** Откат к HEAD: tracked — restore --staged --worktree (untracked и новодобавленные
   *  исчезают целиком), untracked git не знает — удаляются с диска. Файлы могут быть
   *  из разных репозиториев — статус каждого затронутого репо берётся отдельно. */
  async discard(project: ProjectEntry, paths: string[]): Promise<GitOpResult> {
    if (paths.length === 0) return { ok: false, error: 'No files to discard' }
    const nested = await this.nestedRepos(project)
    const statuses = new Map<string, Map<string, GitFileEntry>>()
    const statusOf = async (repo: string): Promise<Map<string, GitFileEntry>> => {
      let map = statuses.get(repo)
      if (map === undefined) {
        const st = await this.status(project, repo.length > 0 ? repo : undefined)
        map = new Map((st.ok && st.status !== null ? st.status.entries : []).map((e) => [e.path, e]))
        statuses.set(repo, map)
      }
      return map
    }
    const pfs = getProjectFs(project, this.getSettings())
    const restore = new Map<string, string[]>()
    for (const path of paths) {
      const repo = nested.find((n) => path.startsWith(`${n}/`)) ?? ''
      const entry = (await statusOf(repo)).get(path)
      const repoDir = join(project.dir, repo)
      const rel = repo.length > 0 ? path.slice(repo.length + 1) : path
      if (entry !== undefined && entry.untracked) {
        try {
          await pfs.rm(pfs.join(repoDir, ...rel.split('/')))
        } catch (err) {
          return { ok: false, error: errorMessage(err) }
        }
        continue
      }
      // У переименованного файла откатываем и старое имя, иначе в индексе останется удаление origPath.
      const rels = [rel]
      if (entry !== undefined && entry.origPath !== null) {
        rels.push(repo.length > 0 ? entry.origPath.slice(entry.origPath.indexOf('/') + 1) : entry.origPath)
      }
      const group = restore.get(repoDir)
      if (group === undefined) restore.set(repoDir, rels)
      else group.push(...rels)
    }
    for (const [dir, rels] of restore) {
      const result = await this.run(
        project,
        ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...rels],
        GIT_TIMEOUT_MS,
        dir
      )
      if (result.code !== 0) return { ok: false, error: errorOf(result, ['restore']) }
    }
    return OK
  }

  /** Коммит в выбранный репозиторий (repo — '' корень / вложенный). */
  async commit(project: ProjectEntry, message: string, amend = false, repo?: string): Promise<GitOpResult> {
    const args = amend ? ['commit', '--amend', '-m', message] : ['commit', '-m', message]
    const result = await this.run(project, args, GIT_TIMEOUT_MS, this.repoCwd(project, repo))
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, ['commit']) }
  }

  /** Сообщение HEAD-коммита (префилл поля при amend); repo — вложенный репозиторий. */
  async headMessage(project: ProjectEntry, repo?: string): Promise<GitMessageResult> {
    const result = await this.run(project, ['log', '-1', '--pretty=%B'], GIT_TIMEOUT_MS, this.repoCwd(project, repo))
    if (result.code !== 0) return { ok: false, error: errorOf(result, ['log']), message: '' }
    return { ok: true, error: null, message: result.stdout.replace(/\n+$/, '') }
  }

  async firstCommitSubject(project: ProjectEntry, source: string, target: string, repo?: string): Promise<GitFirstCommitSubjectResult> {
    const src = branchArg(source)
    const dst = branchArg(target)
    if (src === null || dst === null) return { ok: false, error: 'Invalid branch name', subject: null }
    const cwd = this.repoCwd(project, repo)
    const range = await this.run(project, ['rev-list', '--reverse', src, '--not', dst], GIT_TIMEOUT_MS, cwd)
    if (range.code !== 0) return { ok: false, error: errorOf(range, ['rev-list']), subject: null }
    const hash = (range.stdout.split('\n')[0] ?? '').trim()
    if (hash.length === 0) return { ok: true, error: null, subject: null }
    if (!/^[0-9a-f]{40}$/i.test(hash)) return { ok: false, error: 'Invalid commit hash', subject: null }
    const log = await this.run(project, ['log', '-1', '--pretty=format:%s', hash], GIT_TIMEOUT_MS, cwd)
    if (log.code !== 0) return { ok: false, error: errorOf(log, ['log']), subject: null }
    return { ok: true, error: null, subject: firstCommitSubject([{ subject: log.stdout }]) }
  }

  async push(project: ProjectEntry, repo?: string, tags: string[] = [], tagsOnly = false): Promise<GitOpResult> {
    const cwd = this.repoCwd(project, repo)
    const specs = tagRefspecs(tags)
    if (!Array.isArray(specs)) return { ok: false, error: specs.error }
    const upstream = await this.run(project, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], GIT_TIMEOUT_MS, cwd)
    let args: string[]
    if (tagsOnly) {
      if (specs.length === 0) return { ok: false, error: 'No tags to push' }
      const remote = upstream.code === 0 ? remoteName(upstream.stdout.trim()) : 'origin'
      args = ['push', remote, ...specs]
    } else if (specs.length === 0) {
      args = upstream.code === 0 ? ['push'] : ['push', '-u', 'origin', 'HEAD']
    } else if (upstream.code === 0) {
      const full = upstream.stdout.trim()
      const slash = full.indexOf('/')
      const remote = slash > 0 ? full.slice(0, slash) : 'origin'
      const leaf = slash > 0 ? full.slice(slash + 1) : full
      args = ['push', remote, `HEAD:${leaf}`, ...specs]
    } else {
      args = ['push', '-u', 'origin', 'HEAD', ...specs]
    }
    const result = await this.run(project, args, PUSH_TIMEOUT_MS, cwd)
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, args) }
  }

  /** Ревизии диапазона push без upstream. Есть `refs/remotes/origin` — коммиты, которых нет ни на одной
   *  ветке origin (PHPStorm: `git log <ветка> --not --remotes=origin`). Иначе ближайшая другая
   *  локальная ветка. Одна ветка — вся её история. */
  private async revsWithoutUpstream(project: ProjectEntry, cwd: string, target: string): Promise<string[]> {
    const remote = await this.run(
      project,
      ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'],
      GIT_TIMEOUT_MS,
      cwd
    )
    if (remote.code === 0 && remote.stdout.trim().length > 0) return [target, '--not', '--remotes=origin']
    const parent = await this.closestLocalBranch(project, cwd, target)
    return parent === null ? [target] : [target, '--not', parent]
  }

  private async closestLocalBranch(project: ProjectEntry, cwd: string, target: string): Promise<string | null> {
    const listed = await this.run(
      project,
      ['for-each-ref', '--format=%(refname:short)', 'refs/heads'],
      GIT_TIMEOUT_MS,
      cwd
    )
    if (listed.code !== 0) return null
    let self = target
    if (target === 'HEAD') {
      const current = await this.run(project, ['rev-parse', '--abbrev-ref', 'HEAD'], GIT_TIMEOUT_MS, cwd)
      self = current.code === 0 ? current.stdout.trim() : target
    }
    const names = listed.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((name) => name.length > 0 && name !== self)
    if (names.length === 0) return null
    const counts = await Promise.all(
      names.map(async (name) => {
        const count = await this.run(project, ['rev-list', '--count', target, '--not', name], GIT_TIMEOUT_MS, cwd)
        return { name, n: count.code === 0 ? Number.parseInt(count.stdout.trim(), 10) : Number.NaN }
      })
    )
    let best: { name: string; n: number } | null = null
    for (const row of counts) {
      if (!Number.isFinite(row.n)) continue
      if (best === null || row.n < best.n || (row.n === best.n && branchRank(row.name) < branchRank(best.name))) best = row
    }
    return best?.name ?? null
  }

  /** Локальные теги, имени которых нет на remote. Ошибка сети — пустой список, preview не падает. */
  private async tagsMissingOnRemote(project: ProjectEntry, cwd: string, remote: string): Promise<GitPushTag[]> {
    const local = await this.run(
      project,
      ['for-each-ref', '--format=%(refname:short)%00%(objectname)', 'refs/tags'],
      GIT_TIMEOUT_MS,
      cwd
    )
    if (local.code !== 0) return []
    const remoteList = await this.run(project, ['ls-remote', '--tags', remote], FETCH_TIMEOUT_MS, cwd)
    if (remoteList.code !== 0) return []
    const onRemote = remoteTagNames(remoteList.stdout)
    const tags: GitPushTag[] = []
    for (const line of local.stdout.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      const sep = trimmed.indexOf('\0')
      if (sep <= 0) continue
      const name = trimmed.slice(0, sep).trim()
      const hash = trimmed.slice(sep + 1).trim()
      if (hash.length === 0 || onRemote.has(name) || !isSafeTagName(name)) continue
      tags.push({ name, hash })
    }
    tags.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return tags
  }

  /** Коммиты и теги, которые уйдут при push `branch` (или HEAD). С upstream — `@{u}..ветка`.
   *  Без upstream — `revsWithoutUpstream`. Строки коммитов обрезаны до 100.
   *  Коммитов нет и upstream есть — локальные теги, которых нет на remote. */
  async pushPreview(project: ProjectEntry, branch?: string, repo?: string): Promise<GitPushPreviewResult> {
    const empty = { commits: [] as GitPushCommit[], tags: [] as GitPushTag[], upstream: null, commitCount: 0 }
    const name = branch?.trim() ?? ''
    if (name.length > 0 && (/\s/.test(name) || name.startsWith('-'))) {
      return { ok: false, error: 'Invalid branch name', ...empty }
    }
    const cwd = this.repoCwd(project, repo)
    const target = name.length > 0 ? name : 'HEAD'
    const upstream = await this.run(
      project,
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${target}@{u}`],
      GIT_TIMEOUT_MS,
      cwd
    )
    const upstreamName = upstream.code === 0 ? upstream.stdout.trim() : ''
    const hasUpstream = upstreamName.length > 0
    const revs = hasUpstream ? [`${target}@{u}..${target}`] : await this.revsWithoutUpstream(project, cwd, target)
    const pretty = '--pretty=format:%H%x1f%an%x1f%at%x1f%s%x1f%P%x1f%D%x1e'
    const [log, deco, count] = await Promise.all([
      this.run(project, ['log', '-n', '100', ...revs, pretty], GIT_TIMEOUT_MS, cwd),
      this.run(
        project,
        ['log', ...revs, '--decorate=short', '--simplify-by-decoration', '--pretty=format:%H%x1f%D%x1e'],
        GIT_TIMEOUT_MS,
        cwd
      ),
      this.run(project, ['rev-list', '--count', ...revs], GIT_TIMEOUT_MS, cwd)
    ])
    if (log.code !== 0) return { ok: false, error: errorOf(log, ['log']), ...empty }
    const commits = parseLogRich(log.stdout).map(({ hash, subject, author, date }) => ({ hash, subject, author, date }))
    const parsedCount = count.code === 0 ? Number.parseInt(count.stdout.trim(), 10) : commits.length
    const commitCount = Number.isFinite(parsedCount) ? parsedCount : commits.length
    let tags = deco.code === 0 ? parsePushTags(deco.stdout) : []
    if (hasUpstream && commitCount === 0 && commits.length === 0) {
      tags = await this.tagsMissingOnRemote(project, cwd, remoteName(upstreamName))
    }
    return {
      ok: true,
      error: null,
      commits,
      tags,
      upstream: hasUpstream ? upstreamName : null,
      commitCount
    }
  }

  /** Push конкретной ветки: с upstream — `push <remote> <branch>:<leaf>`, без — `push -u origin <branch>`.
   *  Работает и для не текущей ветки. `tags` — дополнительные refspec тегов; force-with-lease
   *  тогда только на ветку, чтобы не перезаписать теги. `tagsOnly` — только теги, ветку не двигает. */
  async pushBranch(
    project: ProjectEntry,
    branch: string,
    forceWithLease: boolean,
    repo?: string,
    tags: string[] = [],
    tagsOnly = false
  ): Promise<GitOpResult> {
    const name = branch.trim()
    if (name.length === 0 || /\s/.test(name)) return { ok: false, error: 'Invalid branch name' }
    const specs = tagRefspecs(tags)
    if (!Array.isArray(specs)) return { ok: false, error: specs.error }
    const cwd = this.repoCwd(project, repo)
    const upstream = await this.run(
      project,
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${name}@{u}`],
      GIT_TIMEOUT_MS,
      cwd
    )
    let args: string[]
    if (tagsOnly) {
      if (specs.length === 0) return { ok: false, error: 'No tags to push' }
      const remote = upstream.code === 0 ? remoteName(upstream.stdout.trim()) : 'origin'
      args = ['push', remote, ...specs]
    } else if (upstream.code === 0) {
      const full = upstream.stdout.trim()
      const slash = full.indexOf('/')
      const remote = slash > 0 ? full.slice(0, slash) : 'origin'
      const leaf = slash > 0 ? full.slice(slash + 1) : full
      args = ['push', remote, `${name}:${leaf}`, ...forceArgs(forceWithLease, leaf, specs.length > 0), ...specs]
    } else {
      args = ['push', '-u', 'origin', name, ...forceArgs(forceWithLease, name, specs.length > 0), ...specs]
    }
    const result = await this.run(project, args, PUSH_TIMEOUT_MS, cwd)
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, args) }
  }

  /** Pull ветки. Текущая: rebase/merge — `git pull --rebase|--no-rebase`, ff — `merge --ff-only`.
   *  Не текущая: только fast-forward через `fetch . <upstream>:<branch>` (git отказывается
   *  фетчить в checked-out ветку — для неё путь только через pull/merge). */
  async pullBranch(project: ProjectEntry, branch: string, mode: 'rebase' | 'merge' | 'ff', repo?: string): Promise<GitOpResult> {
    const name = branch.trim()
    if (name.length === 0 || /\s/.test(name)) return { ok: false, error: 'Invalid branch name' }
    const cwd = this.repoCwd(project, repo)
    const upstream = await this.run(project, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${name}@{u}`], GIT_TIMEOUT_MS, cwd)
    if (upstream.code !== 0) return { ok: false, error: `No upstream configured for branch '${name}'` }
    const upstreamRef = upstream.stdout.trim()
    const current = await this.run(project, ['rev-parse', '--abbrev-ref', 'HEAD'], GIT_TIMEOUT_MS, cwd)
    const isCurrent = current.code === 0 && current.stdout.trim() === name
    let args: string[]
    if (!isCurrent) {
      args = ['fetch', '.', `${upstreamRef}:${name}`]
    } else if (mode === 'rebase') {
      args = ['pull', '--rebase']
    } else if (mode === 'merge') {
      args = ['pull', '--no-rebase']
    } else {
      args = ['merge', '--ff-only', upstreamRef]
    }
    const result = await this.run(project, args, mode === 'rebase' || mode === 'merge' ? FETCH_TIMEOUT_MS : GIT_TIMEOUT_MS, cwd)
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, args) }
  }

  /** Существует ли путь внутри репозитория (sequencer-каталоги rebase-merge/rebase-apply).
   *  native — node fs; wsl — node fs по UNC (git отдаёт POSIX-путь); ssh — `test -e` на сервере. */
  private async repoPathExists(project: ProjectEntry, dir: string, gitPath: string): Promise<boolean> {
    const settings = this.getSettings()
    if (project.kind === 'ssh') {
      const server = settings.sshServers.find((s) => s.id === project.serverId)
      if (server === undefined) return false
      const result = await getSshService().exec(server, buildBashCommand('test', ['-e', gitPath]), {
        cwd: dir,
        env: null,
        timeoutMs: GIT_TIMEOUT_MS
      })
      return result.code === 0
    }
    let hostPath: string
    if (project.kind === 'wsl') {
      const distro = settings.wslDistro.trim() || (await listWslDistros())[0]
      const posixDir = stripWslUncPrefix(dir)
      if (distro === undefined || posixDir === null) return false
      const base = posixDir.endsWith('/') ? posixDir : `${posixDir}/`
      const abs = gitPath.startsWith('/') ? gitPath : `${base}${gitPath}`
      hostPath = buildWslUncPath(distro, abs)
    } else {
      hostPath = isAbsolute(gitPath) ? gitPath : join(dir, gitPath)
    }
    try {
      return (await stat(hostPath)).isDirectory()
    } catch {
      return false
    }
  }

  /** Состояние sequencer'а (rebase/merge в процессе) для диалога Resolve Conflicts.
   *  rebase — существование каталога rebase-merge/rebase-apply (REBASE_HEAD не годится:
   *  git оставляет его и после успешного rebase), merge — ref MERGE_HEAD (удаляется по
   *  завершении). Репо — корень проекта и вложенные (баг 8). */
  async conflictState(project: ProjectEntry): Promise<GitConflictStateResult> {
    const dirs: Array<{ dir: string; repoRoot: string | null }> = [
      { dir: project.dir, repoRoot: null },
      ...(await this.nestedRepos(project)).map((name) => ({ dir: join(project.dir, name), repoRoot: join(project.dir, name) }))
    ]
    for (const { dir, repoRoot } of dirs) {
      const gitDir = await this.run(project, ['rev-parse', '--git-dir'], GIT_TIMEOUT_MS, dir)
      if (gitDir.code !== 0) continue
      const gitDirPath = gitDir.stdout.trim().replace(/\/+$/, '')
      if (gitDirPath.length > 0) {
        if (await this.repoPathExists(project, dir, `${gitDirPath}/rebase-merge`)) {
          return { ok: true, error: null, state: 'rebase', repoRoot }
        }
        if (await this.repoPathExists(project, dir, `${gitDirPath}/rebase-apply`)) {
          return { ok: true, error: null, state: 'rebase', repoRoot }
        }
      }
      const merge = await this.run(project, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], GIT_TIMEOUT_MS, dir)
      if (merge.code === 0) return { ok: true, error: null, state: 'merge', repoRoot }
    }
    return { ok: true, error: null, state: 'none', repoRoot: null }
  }

  /** Разрешить конфликт одной стороной: `checkout --ours|--theirs -- <path>` + `add` (mark resolved). */
  async conflictResolve(project: ProjectEntry, path: string, side: 'ours' | 'theirs'): Promise<GitOpResult> {
    if (side !== 'ours' && side !== 'theirs') return { ok: false, error: 'Invalid request' }
    for (const [dir, rels] of await this.groupByRepo(project, [path])) {
      const result = await this.run(project, ['checkout', `--${side}`, '--', ...rels], GIT_TIMEOUT_MS, dir)
      if (result.code !== 0) return { ok: false, error: errorOf(result, ['checkout']) }
    }
    return this.stage(project, [path])
  }

  /** Завершить rebase/merge после разрешения конфликтов; GIT_EDITOR=true — редактор не открывать. */
  async conflictContinue(project: ProjectEntry): Promise<GitOpResult> {
    const state = await this.conflictState(project)
    if (state.state === 'none') return { ok: false, error: 'No rebase or merge in progress' }
    const args = state.state === 'rebase' ? ['rebase', '--continue'] : ['merge', '--continue']
    const result = await this.run(project, args, FETCH_TIMEOUT_MS, state.repoRoot ?? undefined, {
      GIT_EDITOR: 'true',
      GIT_SEQUENCE_EDITOR: 'true'
    })
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, args) }
  }

  /** Отменить rebase/merge: `rebase|merge --abort` — рабочее дерево возвращается к состоянию до операции. */
  async conflictAbort(project: ProjectEntry): Promise<GitOpResult> {
    const state = await this.conflictState(project)
    if (state.state === 'none') return { ok: false, error: 'No rebase or merge in progress' }
    const args = state.state === 'rebase' ? ['rebase', '--abort'] : ['merge', '--abort']
    const result = await this.run(project, args, FETCH_TIMEOUT_MS, state.repoRoot ?? undefined)
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, args) }
  }

  /** Перебазировать текущую ветку на onto (`git rebase <onto>`); конфликты — ошибка в UI. */
  async rebaseBranch(project: ProjectEntry, onto: string, repo?: string): Promise<GitOpResult> {
    const target = onto.trim()
    if (target.length === 0 || /\s/.test(target)) return { ok: false, error: 'Invalid branch name' }
    const result = await this.run(project, ['rebase', target], FETCH_TIMEOUT_MS, this.repoCwd(project, repo))
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, ['rebase']) }
  }

  /** Чекаут branch, затем перебазировать её на onto. */
  async checkoutAndRebase(project: ProjectEntry, branch: string, onto: string, repo?: string): Promise<GitOpResult> {
    const switched = await this.checkout(project, branch, false, undefined, repo)
    if (!switched.ok) return switched
    return this.rebaseBranch(project, onto, repo)
  }

  /** Ahead/behind всех локальных веток одним for-each-ref (данные с последнего fetch). */
  async branchSync(project: ProjectEntry, repo?: string): Promise<GitBranchSyncResult> {
    const result = await this.run(
      project,
      [
        'for-each-ref',
        'refs/heads',
        '--format=%(refname:short)%09%(upstream:short)%09%(upstream:track,nobracket)'
      ],
      GIT_TIMEOUT_MS,
      this.repoCwd(project, repo)
    )
    if (result.code !== 0) return { ok: false, error: errorOf(result, ['for-each-ref']), branches: [] }
    const branches: GitBranchSync[] = []
    for (const line of result.stdout.split('\n')) {
      if (line.trim().length === 0) continue
      const [name, upstream = '', track = ''] = line.split('\t')
      const aheadMatch = track.match(/ahead (\d+)/)
      const behindMatch = track.match(/behind (\d+)/)
      branches.push({
        name,
        upstream: upstream.length > 0 ? upstream : null,
        ahead: aheadMatch === null ? 0 : Number(aheadMatch[1]),
        behind: behindMatch === null ? 0 : Number(behindMatch[1]),
        gone: track.trim() === 'gone'
      })
    }
    return { ok: true, error: null, branches }
  }

  /** Забрать изменения с удалений; ошибки (нет сети/remote) — обычный GitOpResult, не throw. */
  async fetch(project: ProjectEntry, repo?: string): Promise<GitOpResult> {
    const result = await this.run(project, ['fetch', '--quiet'], FETCH_TIMEOUT_MS, this.repoCwd(project, repo))
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, ['fetch']) }
  }

  /** Страница лога для дока истории: page считается с 0, порядок по датам. Фильтр — подстрока
   *  сообщения (--grep, без регистра), ветка и/или вложенный репозиторий; query из 4+ hex-символов
   *  дополнительно резолвится как префикс хэша и такой коммит добавляется в начало первой страницы. */
  async log(project: ProjectEntry, page = 0, filter?: GitLogFilter): Promise<GitLogResult> {
    const query = filter?.query?.trim() ?? ''
    const cwd = this.repoCwd(project, filter?.repo)
    const args = [
      'log',
      '--skip',
      String(Math.max(0, page) * GIT_LOG_PAGE_SIZE),
      '-n',
      String(GIT_LOG_PAGE_SIZE + 1),
      '--date-order',
      '--pretty=format:%H%x1f%an%x1f%at%x1f%s%x1f%P%x1f%D%x1e'
    ]
    // Все ветки: globs вместо --all — исключает stash/notes, HEAD — на случай detached.
    if (filter?.all === true) args.push('--glob=refs/heads', '--glob=refs/remotes', '--glob=refs/tags', 'HEAD')
    else if (filter?.branch) args.push(filter.branch)
    if (query.length > 0) args.push('-i', '--fixed-strings', '--grep', query)
    const result = await this.run(project, args, GIT_TIMEOUT_MS, cwd)
    if (result.code !== 0) return { ok: true, error: null, entries: [], hasMore: false }
    const entries = parseLogRich(result.stdout)
    const hasMore = entries.length > GIT_LOG_PAGE_SIZE
    const pageEntries = entries.slice(0, GIT_LOG_PAGE_SIZE)
    if (page === 0 && query.length >= 4 && HASH_RE.test(query)) {
      const known = pageEntries.map((e) => e.hash)
      const alreadyShown = known.some((h) => h.startsWith(query.toLowerCase()))
      if (!alreadyShown) {
        const resolved = await this.run(project, ['rev-parse', '--verify', `${query}^{commit}`], GIT_TIMEOUT_MS, cwd)
        if (resolved.code === 0) {
          const hash = resolved.stdout.trim()
          if (!known.includes(hash)) {
            const one = await this.run(
              project,
              ['log', '-n', '1', '--pretty=format:%H%x1f%an%x1f%at%x1f%s%x1f%P%x1f%D%x1e', hash],
              GIT_TIMEOUT_MS,
              cwd
            )
            const [entry] = one.code === 0 ? parseLogRich(one.stdout) : []
            if (entry !== undefined) pageEntries.unshift(entry)
          }
        }
      }
    }
    const finalEntries = await this.attachGraphMarks(project, pageEntries.slice(0, GIT_LOG_PAGE_SIZE), cwd)
    return { ok: true, error: null, entries: finalEntries, hasMore }
  }

  /** Base-ветка графа: origin/HEAD (если ref существует), иначе первый из origin/main, origin/master, main, master. */
  private async resolveGraphBase(project: ProjectEntry, cwd: string): Promise<string | null> {
    const symbolic = await this.run(project, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], GIT_TIMEOUT_MS, cwd)
    if (symbolic.code === 0) {
      const ref = symbolic.stdout.trim()
      if (ref.length > 0) {
        const ok = await this.run(project, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], GIT_TIMEOUT_MS, cwd)
        if (ok.code === 0) return ref
      }
    }
    for (const candidate of ['origin/main', 'origin/master', 'main', 'master']) {
      const ok = await this.run(project, ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], GIT_TIMEOUT_MS, cwd)
      if (ok.code === 0) return candidate
    }
    return null
  }

  /** Маркеры фрагментов графа для страницы лога; сбой любой git-команды — записи без graph, лог не ломаем. */
  private async attachGraphMarks(project: ProjectEntry, entries: GitLogEntry[], cwd: string): Promise<GitLogEntry[]> {
    if (entries.length === 0) return entries
    const base = await this.resolveGraphBase(project, cwd)
    if (base === null) return entries
    const pageHashes = new Set(entries.map((e) => e.hash))
    const intersect = async (args: string[]): Promise<Set<string>> => {
      const result = await this.run(project, args, GIT_TIMEOUT_MS, cwd)
      const set = new Set<string>()
      if (result.code !== 0) return set
      for (const line of result.stdout.split('\n')) {
        const hash = line.trim()
        if (pageHashes.has(hash)) set.add(hash)
      }
      return set
    }
    const refs = await this.run(
      project,
      ['for-each-ref', 'refs/heads', '--format=%(refname:short)%09%(upstream:short)%09%(upstream:track,nobracket)'],
      GIT_TIMEOUT_MS,
      cwd
    )
    if (refs.code !== 0) return entries
    const locals: { name: string; upstream: string | null }[] = []
    for (const line of refs.stdout.split('\n')) {
      if (line.trim().length === 0) continue
      const [name = '', upstream = '', track = ''] = line.split('\t')
      if (name.length === 0) continue
      locals.push({ name, upstream: upstream.length > 0 && track.trim() !== 'gone' ? upstream : null })
    }
    const head = await this.run(project, ['rev-parse', '--abbrev-ref', 'HEAD'], GIT_TIMEOUT_MS, cwd)
    const headBranch = head.code === 0 && head.stdout.trim() !== 'HEAD' ? head.stdout.trim() : null
    const unpushed = new Map<string, ReadonlySet<string>>()
    const pushed = new Map<string, ReadonlySet<string>>()
    await Promise.all(
      locals.map(async (branch) => {
        if (branch.upstream === null) {
          unpushed.set(branch.name, await intersect(['rev-list', branch.name, '--not', base]))
          return
        }
        const [ahead, onRemote] = await Promise.all([
          intersect(['rev-list', branch.name, '--not', branch.upstream]),
          intersect(['rev-list', branch.upstream, '--not', base])
        ])
        unpushed.set(branch.name, ahead)
        pushed.set(branch.name, onRemote)
      })
    )
    const upstreamNames = new Set(locals.map((b) => b.upstream).filter((u): u is string => u !== null))
    const remotes = await this.run(project, ['for-each-ref', 'refs/remotes', '--format=%(refname:short)'], GIT_TIMEOUT_MS, cwd)
    if (remotes.code === 0) {
      const remoteNames = remotes.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((name) => name.length > 0 && !name.endsWith('/HEAD') && name !== base && !upstreamNames.has(name))
      await Promise.all(
        remoteNames.map(async (name) => {
          const set = await intersect(['rev-list', name, '--not', base])
          if (set.size > 0) pushed.set(name, set)
        })
      )
    }
    const marks = classifyCommitGraph(entries.map((e) => e.hash), unpushed, pushed, headBranch)
    if (marks.size === 0) return entries
    return entries.map((entry) => {
      const mark = marks.get(entry.hash)
      return mark === undefined ? entry : { ...entry, graph: { branch: mark.branch, pushed: mark.pushed } }
    })
  }

  /** Изменённые файлы коммита: diff против первого родителя (merge — только первая ветка),
 *  --root покрывает первый коммит; repo — вложенный репозиторий. */
  async commitFiles(project: ProjectEntry, hash: string, repo?: string): Promise<GitCommitFilesResult> {
    if (!/^[0-9a-f]{4,40}$/i.test(hash)) return { ok: false, error: 'Invalid commit hash', files: [] }
    const args = ['diff-tree', '--no-commit-id', '--name-status', '-r', '--root', '-m', '--first-parent', hash]
    const result = await this.run(project, args, GIT_TIMEOUT_MS, this.repoCwd(project, repo))
    if (result.code !== 0) return { ok: false, error: errorOf(result, ['diff-tree']), files: [] }
    return { ok: true, error: null, files: parseNameStatus(result.stdout) }
  }

  /** Дифф файла в коммите: original — родительская версия, modified — версия коммита.
 *  У корневого коммита родителя нет — original пуст; удалённый файл — modified пуст.
 *  repo — вложенный репозиторий. */
  async commitFileDiff(project: ProjectEntry, hash: string, path: string, repo?: string): Promise<GitCommitFileDiffResult> {
    if (!/^[0-9a-f]{4,40}$/i.test(hash) || path.length === 0) {
      return { ok: false, error: 'Invalid request', original: '', modified: '' }
    }
    const cwd = this.repoCwd(project, repo)
    const parents = await this.run(project, ['rev-list', '--parents', '-n', '1', hash], GIT_TIMEOUT_MS, cwd)
    if (parents.code !== 0) return { ok: false, error: errorOf(parents, ['rev-list']), original: '', modified: '' }
    const tokens = parents.stdout.trim().split(/\s+/).filter((t) => t.length > 0)
    const parent = tokens.length > 1 ? tokens[1]! : null
    const clean = (text: string): string => (text.includes('\0') ? BINARY_PLACEHOLDER : text)
    const missingRevision = /exists on disk, but not in|does not exist|can't be found|unknown revision/i
    let originalText = ''
    if (parent !== null) {
      const original = await this.run(project, ['show', `${parent}:${path}`], GIT_TIMEOUT_MS, cwd)
      if (original.code !== 0 && !missingRevision.test(original.stderr + original.stdout)) {
        return { ok: false, error: errorOf(original, ['show']), original: '', modified: '' }
      }
      if (original.code === 0) originalText = original.stdout
    }
    const modified = await this.run(project, ['show', `${hash}:${path}`], GIT_TIMEOUT_MS, cwd)
    if (modified.code !== 0 && !missingRevision.test(modified.stderr + modified.stdout)) {
      return { ok: false, error: errorOf(modified, ['show']), original: '', modified: '' }
    }
    return {
      ok: true,
      error: null,
      original: clean(originalText),
      modified: clean(modified.code === 0 ? modified.stdout : '')
    }
  }

  async branches(project: ProjectEntry, all = false, repo?: string): Promise<GitBranchesResult> {
    const args = all
      ? ['branch', '--all', '--format=%(refname:short)']
      : ['branch', '--list', '--format=%(refname:short)']
    const result = await this.run(project, args, GIT_TIMEOUT_MS, this.repoCwd(project, repo))
    if (result.code !== 0) return { ok: false, error: errorOf(result, ['branch']), branches: [] }
    const branches = result.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && l !== 'HEAD')
    return { ok: true, error: null, branches }
  }

  async checkout(project: ProjectEntry, name: string, create: boolean, startPoint?: string, repo?: string, mode?: GitCheckoutMode): Promise<GitOpResult> {
    const trimmed = name.trim()
    if (trimmed.length === 0 || /\s/.test(trimmed)) return { ok: false, error: 'Invalid branch name' }
    const start = startPoint?.trim() ?? ''
    if (start.length > 0 && /\s/.test(start)) return { ok: false, error: 'Invalid branch name' }
    const cwd = this.repoCwd(project, repo)
    let result: GitOpResult
    if (!create && mode === 'force') {
      const args = ['checkout', '-f', trimmed]
      const run = await this.run(project, args, GIT_TIMEOUT_MS, cwd)
      result = run.code === 0 ? OK : { ok: false, error: errorOf(run, args) }
    } else if (!create && mode === 'smart') {
      result = await this.smartCheckout(project, trimmed, cwd)
    } else {
      const args = create ? ['checkout', '-b', trimmed, ...(start.length > 0 ? [start] : [])] : ['checkout', trimmed]
      const run = await this.run(project, args, GIT_TIMEOUT_MS, cwd)
      result = run.code === 0 ? OK : { ok: false, error: errorOf(run, args) }
    }
    if (result.ok) this.onCheckoutSuccess?.(project)
    return result
  }

  /** Хук после успешного чекаута (деплой: синхронизация изменений ветки). */
  onCheckoutSuccess?: (project: ProjectEntry) => void

  /** Файлы, изменившиеся между двумя git-позициями (--name-status); при ошибке — пустой список.
   *  status: 'A'|'M'|'D'|'R…'; у переименований origPath — старый путь. */
  async nameStatusDiff(project: ProjectEntry, from: string, to: string): Promise<Array<{ status: string; path: string; origPath?: string }>> {
    const result = await this.run(project, ['diff', '--name-status', '--no-renames', '-z', from, to])
    if (result.code !== 0) return []
    // -z: записи NUL-разделены: статус, путь[, старый путь]
    const parts = result.stdout.split('\0').filter((p) => p.length > 0)
    const out: Array<{ status: string; path: string; origPath?: string }> = []
    for (let i = 0; i < parts.length; ) {
      const status = parts[i++] ?? ''
      if (status.length === 0) break
      if (status.startsWith('R') || status.startsWith('C')) {
        const orig = parts[i++] ?? ''
        const path = parts[i++] ?? ''
        if (path.length > 0) out.push({ status, path, origPath: orig })
      } else {
        const path = parts[i++] ?? ''
        if (path.length > 0) out.push({ status, path })
      }
    }
    return out
  }

  /** Smart checkout: stash → checkout → stash pop. Если возврат изменений конфликтует
   *  на новой ветке — откат: назад на исходную позицию HEAD и восстановление изменений там. */
  private async smartCheckout(project: ProjectEntry, name: string, cwd: string): Promise<GitOpResult> {
    const head = await this.run(project, ['rev-parse', '--abbrev-ref', 'HEAD'], GIT_TIMEOUT_MS, cwd)
    const original = head.code === 0 ? head.stdout.trim() : ''
    const stash = await this.run(
      project,
      ['stash', 'push', '--include-untracked', '-m', `PiWright: before checkout ${name}`],
      GIT_TIMEOUT_MS,
      cwd
    )
    if (stash.code !== 0) return { ok: false, error: errorOf(stash, ['stash', 'push']) }
    const stashed = !stash.stdout.includes('No local changes to save')
    const args = ['checkout', name]
    const checkout = await this.run(project, args, GIT_TIMEOUT_MS, cwd)
    if (checkout.code !== 0) {
      if (stashed) await this.run(project, ['stash', 'pop'], GIT_TIMEOUT_MS, cwd)
      return { ok: false, error: errorOf(checkout, args) }
    }
    if (!stashed) return OK
    const pop = await this.run(project, ['stash', 'pop'], GIT_TIMEOUT_MS, cwd)
    if (pop.code === 0) return OK
    if (original.length > 0) {
      await this.run(project, ['checkout', '-f', original], GIT_TIMEOUT_MS, cwd)
      const back = await this.run(project, ['stash', 'pop'], GIT_TIMEOUT_MS, cwd)
      if (back.code === 0) {
        return {
          ok: false,
          error: `Checkout of '${name}' aborted: the stashed changes conflict with it, the original branch was restored.`
        }
      }
      // Повторный pop мог споткнуться на untracked-файлах, уже возвращённых конфликтным apply,
      // при том что tracked-изменения он тоже вернул — добираем содержимое стеша напрямую и снимаем запись.
      const rescue = await this.run(project, ['checkout', 'stash@{0}', '--', '.'], GIT_TIMEOUT_MS, cwd)
      if (rescue.code === 0) await this.run(project, ['stash', 'drop'], GIT_TIMEOUT_MS, cwd)
      return { ok: false, error: `Checkout of '${name}' aborted: the stashed changes conflict with it, the original branch was restored.` }
    }
    return { ok: false, error: `Checkout of '${name}' succeeded, but restoring the stashed changes failed, they are kept in stash.` }
  }

  async renameBranch(project: ProjectEntry, oldName: string, newName: string, repo?: string): Promise<GitOpResult> {
    const from = oldName.trim()
    const to = newName.trim()
    if (from.length === 0 || to.length === 0 || /\s/.test(from) || /\s/.test(to)) {
      return { ok: false, error: 'Invalid branch name' }
    }
    const args = ['branch', '-m', from, to]
    const result = await this.run(project, args, GIT_TIMEOUT_MS, this.repoCwd(project, repo))
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, args) }
  }

  async deleteBranch(project: ProjectEntry, name: string, repo?: string): Promise<GitOpResult> {
    const trimmed = name.trim()
    if (trimmed.length === 0 || /\s/.test(trimmed)) return { ok: false, error: 'Invalid branch name' }
    const args = ['branch', '-d', trimmed]
    const result = await this.run(project, args, GIT_TIMEOUT_MS, this.repoCwd(project, repo))
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, args) }
  }

  async cherryPick(project: ProjectEntry, hash: string, repo?: string): Promise<GitOpResult> {
    if (!HASH_RE.test(hash)) return { ok: false, error: 'Invalid commit hash' }
    const args = ['cherry-pick', hash]
    const result = await this.run(project, args, GIT_TIMEOUT_MS, this.repoCwd(project, repo))
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, args) }
  }

  async revertCommit(project: ProjectEntry, hash: string, repo?: string): Promise<GitOpResult> {
    if (!HASH_RE.test(hash)) return { ok: false, error: 'Invalid commit hash' }
    const args = ['revert', '--no-edit', hash]
    const result = await this.run(project, args, GIT_TIMEOUT_MS, this.repoCwd(project, repo))
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, args) }
  }

  async resetBranch(project: ProjectEntry, hash: string, mode: 'soft' | 'mixed' | 'hard', repo?: string): Promise<GitOpResult> {
    if (!HASH_RE.test(hash) || !RESET_MODES.has(mode)) return { ok: false, error: 'Invalid request' }
    const args = ['reset', `--${mode}`, hash]
    const result = await this.run(project, args, GIT_TIMEOUT_MS, this.repoCwd(project, repo))
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, args) }
  }

  async tagCreate(project: ProjectEntry, name: string, hash: string, repo?: string): Promise<GitOpResult> {
    const trimmed = name.trim()
    if (trimmed.length === 0 || /\s/.test(trimmed) || trimmed.startsWith('-')) {
      return { ok: false, error: 'Invalid tag name' }
    }
    if (!HASH_RE.test(hash)) return { ok: false, error: 'Invalid commit hash' }
    const args = ['tag', trimmed, hash]
    const result = await this.run(project, args, GIT_TIMEOUT_MS, this.repoCwd(project, repo))
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, args) }
  }

  async tagRename(project: ProjectEntry, oldName: string, newName: string, repo?: string): Promise<GitOpResult> {
    const from = oldName.trim()
    const to = newName.trim()
    if (
      from.length === 0 ||
      to.length === 0 ||
      /\s/.test(from) ||
      /\s/.test(to) ||
      from.startsWith('-') ||
      to.startsWith('-')
    ) {
      return { ok: false, error: 'Invalid tag name' }
    }
    if (from === to) return OK
    const cwd = this.repoCwd(project, repo)
    const format = await this.run(project, ['check-ref-format', `refs/tags/${to}`], GIT_TIMEOUT_MS, cwd)
    if (format.code !== 0) return { ok: false, error: 'Invalid tag name' }
    const created = await this.run(
      project,
      ['update-ref', `refs/tags/${to}`, `refs/tags/${from}`, '0'.repeat(40)],
      GIT_TIMEOUT_MS,
      cwd
    )
    if (created.code !== 0) return { ok: false, error: errorOf(created, ['update-ref']) }
    const removed = await this.run(project, ['tag', '-d', from], GIT_TIMEOUT_MS, cwd)
    if (removed.code !== 0) {
      await this.run(project, ['update-ref', '-d', `refs/tags/${to}`], GIT_TIMEOUT_MS, cwd)
      return { ok: false, error: errorOf(removed, ['tag']) }
    }
    return OK
  }

  async tagDelete(project: ProjectEntry, name: string, repo?: string): Promise<GitOpResult> {
    const trimmed = name.trim()
    if (trimmed.length === 0 || /\s/.test(trimmed) || trimmed.startsWith('-')) {
      return { ok: false, error: 'Invalid tag name' }
    }
    const result = await this.run(project, ['tag', '-d', trimmed], GIT_TIMEOUT_MS, this.repoCwd(project, repo))
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, ['tag']) }
  }

  /** Выкинуть коммит из истории текущей ветки: rebase --onto <hash>^ <hash> (без редактора).
   *  Конфликты не разрешаем автоматически — ошибка git уходит в UI, пользователь разбирается сам. */
  async dropCommit(project: ProjectEntry, hash: string, repo?: string): Promise<GitOpResult> {
    if (!HASH_RE.test(hash)) return { ok: false, error: 'Invalid commit hash' }
    const cwd = this.repoCwd(project, repo)
    const full = await this.run(project, ['rev-parse', '--verify', `${hash}^{commit}`], GIT_TIMEOUT_MS, cwd)
    if (full.code !== 0) return { ok: false, error: errorOf(full, ['rev-parse']) }
    const resolved = full.stdout.trim()
    if (!(await this.hasParent(project, resolved, cwd))) return { ok: false, error: 'Root commit cannot be dropped' }
    const args = ['rebase', '--autostash', '--onto', `${resolved}^`, resolved]
    const result = await this.run(project, args, GIT_TIMEOUT_MS, cwd)
    return result.code === 0 ? OK : { ok: false, error: errorOf(result, args) }
  }

  /** Новое сообщение коммита: HEAD — `commit --amend --only` (индекс не трогается),
   *  более старый — неинтерактивный rebase -i с reword целевого коммита; repo — вложенный репозиторий. */
  async editCommitMessage(project: ProjectEntry, hash: string, message: string, repo?: string): Promise<GitOpResult> {
    const trimmed = message.trim()
    if (!HASH_RE.test(hash) || trimmed.length === 0) return { ok: false, error: 'Invalid request' }
    const cwd = this.repoCwd(project, repo)
    const full = await this.run(project, ['rev-parse', '--verify', `${hash}^{commit}`], GIT_TIMEOUT_MS, cwd)
    if (full.code !== 0) return { ok: false, error: errorOf(full, ['rev-parse']) }
    const resolved = full.stdout.trim()
    const head = await this.run(project, ['rev-parse', 'HEAD'], GIT_TIMEOUT_MS, cwd)
    if (head.code === 0 && head.stdout.trim() === resolved) {
      const args = ['commit', '--amend', '--only', '-m', message]
      const result = await this.run(project, args, GIT_TIMEOUT_MS, cwd)
      return result.code === 0 ? OK : { ok: false, error: errorOf(result, ['commit']) }
    }
    if (!(await this.hasParent(project, resolved, cwd))) {
      return { ok: false, error: 'Cannot reword the root commit' }
    }
    return await this.rebaseEdit(project, 'reword', resolved, message, cwd)
  }

  /** Уплотнить коммит в родительский с новым сообщением: rebase -i от родителя родителя,
   *  pick родителя + squash цели. Родитель должен сам иметь родителя (не быть корнем).
   *  repo — вложенный репозиторий. */
  async squashInto(project: ProjectEntry, hash: string, message: string, repo?: string): Promise<GitOpResult> {
    const trimmed = message.trim()
    if (!HASH_RE.test(hash) || trimmed.length === 0) return { ok: false, error: 'Invalid request' }
    const cwd = this.repoCwd(project, repo)
    const full = await this.run(project, ['rev-parse', '--verify', `${hash}^{commit}`], GIT_TIMEOUT_MS, cwd)
    if (full.code !== 0) return { ok: false, error: errorOf(full, ['rev-parse']) }
    const resolved = full.stdout.trim()
    if (!(await this.hasParent(project, resolved, cwd))) {
      return { ok: false, error: 'Root commit has no parent to squash into' }
    }
    const parent = (await this.run(project, ['rev-parse', `${resolved}^`], GIT_TIMEOUT_MS, cwd)).stdout.trim()
    if (!(await this.hasParent(project, parent, cwd))) {
      return { ok: false, error: 'Cannot squash into the root commit' }
    }
    return await this.rebaseEdit(project, 'squash', resolved, message, cwd)
  }

  private async hasParent(project: ProjectEntry, resolved: string, cwd?: string): Promise<boolean> {
    const parents = await this.run(project, ['rev-list', '--parents', '-n', '1', resolved], GIT_TIMEOUT_MS, cwd)
    if (parents.code !== 0) return false
    return parents.stdout.trim().split(/\s+/).filter((t) => t.length > 0).length > 1
  }

  /** Неинтерактивный `git rebase -i`: sequence.editor помечает целевой коммит (reword/squash),
   *  core.editor подставляет готовое сообщение из файла. native — node-скрипты через
   *  process.execPath (ELECTRON_RUN_AS_NODE), wsl — sed/cp с временным файлом в каталоге проекта. */
  private async rebaseEdit(
    project: ProjectEntry,
    verb: 'reword' | 'squash',
    hash: string,
    message: string,
    cwd = project.dir
  ): Promise<GitOpResult> {
    const short = hash.slice(0, 7)
    const args: string[] = []
    const cleanup: string[] = []
    let env: NodeJS.ProcessEnv | undefined
    try {
      if (project.kind === 'native') {
        const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        const msgPath = join(tmpdir(), `piwright-msg-${stamp}.txt`)
        const seqPath = join(tmpdir(), `piwright-seq-${stamp}.js`)
        const editorPath = join(tmpdir(), `piwright-editor-${stamp}.js`)
        const seqScript = [
          "const fs = require('fs')",
          'const [short, verb, file] = process.argv.slice(2)',
          "let text = fs.readFileSync(file, 'utf8')",
          "text = text.replace(new RegExp('^pick (' + short + '[0-9a-f]*)', 'm'), verb + ' $1')",
          "fs.writeFileSync(file, text)",
          ''
        ].join('\n')
        const editorScript = [
          "const fs = require('fs')",
          'const [src, dst] = process.argv.slice(2)',
          'fs.copyFileSync(src, dst)',
          ''
        ].join('\n')
        await writeFile(msgPath, message, 'utf8')
        await writeFile(seqPath, seqScript, 'utf8')
        await writeFile(editorPath, editorScript, 'utf8')
        cleanup.push(msgPath, seqPath, editorPath)
        const execPath = process.execPath.replace(/\\/g, '/')
        const seqCmd = `"${execPath}" "${seqPath.replace(/\\/g, '/')}" ${short} ${verb}`
        const editorCmd = `"${execPath}" "${editorPath.replace(/\\/g, '/')}" "${msgPath.replace(/\\/g, '/')}"`
        args.push('-c', `sequence.editor=${seqCmd}`, '-c', `core.editor=${editorCmd}`)
        env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      } else {
        const msgName = '.piwright-rebase-msg.tmp'
        const msgPath = getProjectFs(project, this.getSettings()).join(cwd, msgName)
        await getProjectFs(project, this.getSettings()).writeFile(msgPath, message)
        cleanup.push(msgPath)
        args.push(
          '-c',
          `sequence.editor=sed -i "s/^pick \\(${short}[0-9a-f]*\\)/${verb} \\1/"`,
          '-c',
          `core.editor=cp ${msgName}`
        )
      }
      args.push('rebase', '--autostash', '-i', verb === 'squash' ? `${hash}^^` : `${hash}^`)
      const result = await this.run(project, args, GIT_TIMEOUT_MS, cwd, env)
      return result.code === 0 ? OK : { ok: false, error: errorOf(result, ['rebase']) }
    } finally {
      for (const path of cleanup) {
        try {
          if (path.startsWith(cwd)) await getProjectFs(project, this.getSettings()).rm(path)
          else await unlink(path)
        } catch {
          // файла уже нет
        }
      }
    }
  }

  private async worktreeRepoRoot(project: ProjectEntry): Promise<string | null> {
    const result = await this.run(project, ['rev-parse', '--show-toplevel'])
    return result.code === 0 ? result.stdout.trim() || null : null
  }

  /** Снапшот рабочего дерева для чекпоинта (rewind): полный снимок (tracked + untracked, без
   *  ignored) через временный индекс GIT_INDEX_FILE — dangling tree в объектной базе; индекс,
   *  stash и рабочий каталог пользователя не трогаются. */
  async checkpointCapture(project: ProjectEntry): Promise<CheckpointCaptureResult> {
    const root = await this.worktreeRepoRoot(project)
    if (root === null) return { ok: false, error: 'Not a git repository', sha: null }
    const tempIndex = join(tmpdir(), `piwright-ckpt-${randomUUID()}.index`)
    let indexFile = tempIndex
    let sshCleanup: { server: SshServerEntry; command: string } | null = null
    if (project.kind === 'ssh') {
      // Временный индекс — на сервере внутри .git (git сам его создаст), локальный файл не нужен.
      indexFile = `${root}/.git/piwright-ckpt-${randomUUID()}.index`
      const server = this.getSettings().sshServers.find((s) => s.id === project.serverId)
      if (server === undefined) return { ok: false, error: 'SSH server for this project is missing. Check settings.', sha: null }
      sshCleanup = { server, command: `rm -f ${shellQuote(indexFile)}` }
    } else if (project.kind === 'wsl') {
      const settings = this.getSettings()
      const distro = settings.wslDistro.trim() || (await listWslDistros())[0]
      const wslIndex = distro === undefined ? null : await wslPathFor(distro, tempIndex)
      if (wslIndex === null) return { ok: false, error: 'No WSL distro available. Set it in settings.', sha: null }
      indexFile = wslIndex
    }
    try {
      const env = { GIT_INDEX_FILE: indexFile }
      const add = await this.exec(project, ['add', '-A'], CHECKPOINT_TIMEOUT_MS, root, env)
      if (add.code !== 0) return { ok: false, error: errorOf(add, ['add', '-A']), sha: null }
      const tree = await this.exec(project, ['write-tree'], CHECKPOINT_TIMEOUT_MS, root, env)
      if (tree.code !== 0) return { ok: false, error: errorOf(tree, ['write-tree']), sha: null }
      const sha = tree.stdout.trim()
      return /^[0-9a-f]{40}$/i.test(sha)
        ? { ok: true, error: null, sha }
        : { ok: false, error: 'write-tree returned no tree sha', sha: null }
    } finally {
      if (sshCleanup !== null) {
        void getSshService()
          .exec(sshCleanup.server, sshCleanup.command, { timeoutMs: 5000 })
          .catch(() => {})
      }
      try {
        await unlink(tempIndex)
      } catch {
        // файла может не быть — не критично
      }
    }
  }

  /** Восстановление рабочего дерева из снапшота чекпоинта: текущее состояние (включая untracked)
   *  уходит в stash как страховка, затем read-tree -u --reset и mixed reset (индекс — к HEAD). */
  async checkpointRestore(project: ProjectEntry, sha: string): Promise<GitOpResult> {
    const root = await this.worktreeRepoRoot(project)
    if (root === null) return { ok: false, error: 'Not a git repository' }
    if (!/^[0-9a-f]{40}$/i.test(sha)) return { ok: false, error: 'Invalid checkpoint sha' }
    const stash = await this.run(
      project,
      ['stash', 'push', '-u', '-m', `PiWright rewind backup ${new Date().toISOString()}`],
      CHECKPOINT_TIMEOUT_MS,
      root
    )
    const stashRefused = `${stash.stdout}\n${stash.stderr}`.toLowerCase().includes('no local changes to save')
    if (stash.code !== 0 && !stashRefused) return { ok: false, error: errorOf(stash, ['stash', 'push']) }
    const restore = await this.run(project, ['read-tree', '-u', '--reset', sha], CHECKPOINT_TIMEOUT_MS, root)
    if (restore.code !== 0) return { ok: false, error: errorOf(restore, ['read-tree']) }
    // Индекс после read-tree равен снапшоту — возвращаем к HEAD, изменения остаются незастейдженными.
    const head = await this.run(project, ['rev-parse', '--verify', '-q', 'HEAD'], GIT_TIMEOUT_MS, root)
    if (head.code === 0) {
      const reset = await this.run(project, ['reset'], CHECKPOINT_TIMEOUT_MS, root)
      if (reset.code !== 0) return { ok: false, error: errorOf(reset, ['reset']) }
    }
    return OK
  }

  /** Хост-каталог worktree для сессий: native — путь как есть, wsl — UNC дистрибутива. */
  private async worktreeHostDir(project: ProjectEntry, backendPath: string): Promise<string> {
    if (project.kind !== 'wsl') return backendPath
    const settings = this.getSettings()
    const distro = settings.wslDistro.trim() || (await listWslDistros())[0]
    return distro === undefined ? backendPath : buildWslUncPath(distro, backendPath)
  }

  /** Присоединиться к worktree или создать: существующий worktree → без git-операции,
   *  ветка worktree-<name> есть → add без -b, иначе add -b от HEAD. Порт WorktreeManager.create. */
  async worktreeCreate(project: ProjectEntry, name: string): Promise<WorktreeCreateResult> {
    const trimmed = name.trim()
    const branch = validateWorktreeName(trimmed) ? worktreeBranchFor(trimmed) : null
    if (branch === null) return { ok: false, error: 'Invalid worktree name', dir: null, name: trimmed, branch: null }
    const root = await this.worktreeRepoRoot(project)
    if (root === null) return { ok: false, error: 'Not a git repository', dir: null, name: trimmed, branch }
    const listed = await this.run(project, ['worktree', 'list', '--porcelain'])
    if (listed.code !== 0) {
      return { ok: false, error: errorOf(listed, ['worktree', 'list']), dir: null, name: trimmed, branch }
    }
    if (!hasWorktreeNamed(listed.stdout, trimmed)) {
      const branchOut = await this.run(project, ['branch', '--list', branch])
      const branchExists = branchOut.code === 0 && branchOut.stdout.trim().length > 0
      const path = worktreePathFor(root, trimmed)
      const args = branchExists ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path, 'HEAD']
      const out = await this.run(project, args)
      if (out.code !== 0) return { ok: false, error: errorOf(out, args), dir: null, name: trimmed, branch }
    }
    return { ok: true, error: null, dir: await this.worktreeHostDir(project, worktreePathFor(root, trimmed)), name: trimmed, branch }
  }

  /** `git worktree remove [--force]`; ветку не трогаем. Порт WorktreeManager.remove.
   *  project может быть самим worktree (кнопка в шапке чата) — root считаем от родительского репо. */
  async worktreeRemove(project: ProjectEntry, name: string, force: boolean): Promise<WorktreeRemoveResult> {
    const trimmed = name.trim()
    if (!validateWorktreeName(trimmed)) return { ok: false, error: 'Invalid worktree name', uncommitted: false }
    const wt = splitWorktreeHostDir(project.dir)
    const baseDir = wt !== null ? { ...project, dir: wt.root } : project
    const root = await this.worktreeRepoRoot(baseDir)
    if (root === null) return { ok: false, error: 'Not a git repository', uncommitted: false }
    const args = ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePathFor(root, trimmed)]
    // cwd — родительский репо: git не может удалить каталог, который сам является его cwd.
    const out = await this.run(baseDir, args)
    if (out.code === 0) return { ok: true, error: null, uncommitted: false }
    const message = out.stderr.trim() || out.stdout.trim() || `git worktree remove failed (exit ${out.code})`
    return { ok: false, error: message, uncommitted: isUncommittedChangesError(message) }
  }

  /** Синк worktree-ветки с базовой перед новой итерацией петли: merge ветки, которая checkout
   *  в корневом репо, в worktree-<name>. Без синка агент итерации видит устаревший код и может
   *  выйти из worktree (создать свой). Конфликт/отказ → merge --abort, ok:false — вызыватель
   *  спавнит итерацию как есть и показывает уведомление. */
  async worktreeMergeBase(project: ProjectEntry): Promise<WorktreeSyncResult> {
    const wt = splitWorktreeHostDir(project.dir)
    if (wt === null) return { ok: true, error: null }
    const baseOut = await this.run(project, ['branch', '--show-current'], GIT_TIMEOUT_MS, wt.root)
    const base = baseOut.stdout.trim()
    if (baseOut.code !== 0) return { ok: false, error: errorOf(baseOut, ['branch']) }
    if (base.length === 0) return { ok: false, error: 'Base branch not found (detached HEAD in the root checkout?)' }
    const merge = await this.run(project, ['merge', '--no-edit', base])
    if (merge.code === 0) return { ok: true, error: null }
    // Конфликт оставляет merge в процессе — откатываем, чтобы не оставить поломанное дерево.
    await this.run(project, ['merge', '--abort'])
    return { ok: false, error: errorOf(merge, ['merge']) }
  }

  /** Сообщение коммита: `git diff --staged` выбранного репозитория → промпт → одноразовый pi
   *  (RPC, без сессии и расширений) → текст ответа. Ход завершается по `agent_settled`. */
  async generateCommitMessage(project: ProjectEntry, repo?: string): Promise<GitMessageResult> {
    const diff = await this.run(project, ['diff', '--staged'], GIT_TIMEOUT_MS, this.repoCwd(project, repo))
    if (diff.code !== 0) return { ok: false, error: errorOf(diff, ['diff']), message: '' }
    if (diff.stdout.trim().length === 0) return { ok: false, error: 'No staged changes', message: '' }
    const combined = diff.stdout
    if (combined.trim().length === 0) return { ok: false, error: 'No staged changes', message: '' }

    const created = await createPiBackend(project, this.getSettings())
    if (created.backend === null) return { ok: false, error: created.error, message: '' }

    return await new Promise<GitMessageResult>((resolve) => {
      let text = ''
      let done = false
      let timer: NodeJS.Timeout | null = null
      const finish = (result: GitMessageResult): void => {
        if (done) return
        done = true
        if (timer !== null) clearTimeout(timer)
        conn.close()
        resolve(result)
      }
      const conn = new PiConnection(created.backend!.spawner, {
        onEvent: (type, payload) => {
          if (type === 'message_update') {
            const event = obj(payload, 'assistantMessageEvent')
            if (str(event, 'type') === 'text_delta') text += str(event, 'delta') ?? ''
            return
          }
          if (type === 'agent_settled') {
            const message = cleanCommitMessage(text)
            finish(
              message.length > 0
                ? { ok: true, error: null, message }
                : { ok: false, error: 'Model returned an empty message', message: '' }
            )
          }
        },
        onExtensionUiRequest: () => {},
        onDisconnected: (cause, exitCode, stderrTail) =>
          finish({ ok: false, error: `pi exited (code ${exitCode ?? '?'}). stderr: ${stderrTail || cause || '—'}`, message: '' })
      })
      timer = setTimeout(() => finish({ ok: false, error: 'Commit message generation timed out', message: '' }), GEN_TIMEOUT_MS)
      timer.unref()
      void (async () => {
        try {
          const args = ['--mode', 'rpc', '--no-session', '--no-extensions', '--no-tools', '--no-mcp']
          await conn.start({ cwd: project.dir, args })
          await conn.request('get_state')
          const response = await conn.request('prompt', { message: buildCommitPrompt(combined) })
          if (!response.success) finish({ ok: false, error: `prompt failed: ${response.error ?? 'no details'}`, message: '' })
        } catch (err) {
          finish({ ok: false, error: errorMessage(err), message: '' })
        }
      })()
    })
  }
}
