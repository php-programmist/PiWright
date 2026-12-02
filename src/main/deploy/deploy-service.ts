/** DeployService: автозагрузка файлов проекта на внешний хост по SFTP (PHPStorm Deployment).
 *  Цели — settings.projectDeployTargets[projectKey]; сервер — запись settings.sshServers
 *  (секреты — ssh-secrets.json). Режимы: off / save (запись из редактора) / auto.
 *  auto + watcher — chokidar (native) или свой поллер (WSL: find внутри дистрибутива) на папки
 *  маппинга (debounce-батч); auto + events — явные события: onLocalWrite (редактор),
 *  onTurnEnd (git status), onCheckout (reflog-дифф).
 *  ssh-проекты не деплоятся (файлы уже на сервере). */
import { spawn } from 'node:child_process'
import { promises as fs, type Dirent } from 'node:fs'
import { createHash } from 'node:crypto'
import { join as joinPath, dirname as dirnamePath, posix, win32 } from 'node:path'
import * as chokidar from 'chokidar'
import type { SFTPWrapper } from 'ssh2'
import type { DeployCompareResult, DeployCompareRow, DeployJournalEntry, DeployOpResult, DeployStatResult, DeploySyncApplyItem, DeploySyncApplyResult, DeployTargetEntry, FileReadResult, ProjectEntry, Settings, SshListDirResult, SshOpResult, SshServerEntry } from '../../shared/ipc-contracts'
import { errorMessage } from '../../shared/errors'
import { isDeployExcluded, mapDeployPath, reverseMapDeployPath } from '../../shared/deploy-paths'
import { parseWslUnc } from '../pi/backends/shell'
import { SshProjectFs } from '../fs/project-fs'
import { resolveWithinRootHost } from '../files/file-service'
import { projectKeyOf } from '../settings/project-settings'
import type { GitService } from '../git/git-service'
import type { SshService } from '../ssh/ssh-service'

const DEBOUNCE_MS = 1500
const MAX_EDIT_BYTES = 2 * 1024 * 1024
const WSL_POLL_INTERVAL_MS = 1500
const WSL_SCAN_TIMEOUT_MS = 60_000
/** Формат find: mtime<US>путь<RS> — управляющие сепараторы не встречаются в именах файлов. */
const WSL_FIND_FORMAT = '%T@\\037%p\\036'
const WATCHER_IGNORES = ['**/.git/**', '**/node_modules/**', '**/.piwright/**']

/** Сравнение папок: служебные каталоги не сравниваем (как вотчер деплоя). */
const COMPARE_IGNORED = new Set(['.git', 'node_modules', '.piwright'])
const MAX_COMPARE_ENTRIES = 20000
/** Файлы больше этого размера не сравниваются по содержимому (только по размеру). */
const MAX_HASH_BYTES = 5 * 1024 * 1024

interface WalkEntry {
  isDir: boolean
  size: number
  mtimeMs: number
}

function md5(buffer: Buffer): string {
  return createHash('md5').update(buffer).digest('hex')
}

export { mapDeployPath } from '../../shared/deploy-paths'

interface Poller {
  timer: NodeJS.Timeout
  roots: Set<string>
  /** rel → mtimeMs (файлы и каталоги); null до первого скана. */
  snapshot: Map<string, number> | null
  /** Источник последнего снимка: mtime внутри WSL ≠ mtime через 9P (UNC), снимки
   *  разных источников несравнимы. */
  snapshotSource: 'wsl' | 'unc' | null
  scanning: boolean
}

interface ProjectState {
  watcher: chokidar.FSWatcher | null
  poller: Poller | null
  pending: Map<string, 'up' | 'del'>
  timer: NodeJS.Timeout | null
  busy: boolean
}

/** Контекст передачи для журнала: ручные операции (Upload/Download Here, Sync) знают проект и цель. */
interface JournalCtx {
  project: ProjectEntry
  target: DeployTargetEntry
}

function sameRoots(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((v) => b.has(v))
}

export class DeployService {
  private readonly states = new Map<string, ProjectState>()

  /** Запись журнала передач (панель «Журнал передачи файлов» в renderer); null — подписчика нет. */
  onJournal: ((entry: DeployJournalEntry) => void) | null = null

  constructor(
    private readonly getSettings: () => Settings,
    private readonly ssh: SshService,
    private readonly git: GitService
  ) {}

  private key(project: ProjectEntry): string {
    return projectKeyOf(project)
  }

  /** Запись в журнал передач (если подписчик подключён). */
  private journal(ctx: JournalCtx, op: DeployJournalEntry['op'], localPath: string, remotePath: string, ok: boolean, error: string | null, source: DeployJournalEntry['source']): void {
    if (this.onJournal === null) return
    const dir = ctx.project.dir.replace(/[\\/]+$/, '')
    const name = ctx.project.name !== undefined && ctx.project.name.length > 0 ? ctx.project.name : dir.split(/[\\/]/).pop() ?? dir
    this.onJournal({ ts: Date.now(), project: name, target: ctx.target.name, op, localPath, remotePath, ok, error, source })
  }

  private state(project: ProjectEntry): ProjectState {
    const key = this.key(project)
    let state = this.states.get(key)
    if (state === undefined) {
      state = { watcher: null, poller: null, pending: new Map(), timer: null, busy: false }
      this.states.set(key, state)
    }
    return state
  }

  private targetsFor(project: ProjectEntry): DeployTargetEntry[] {
    if (project.kind === 'ssh') return []
    return this.getSettings().projectDeployTargets[this.key(project)] ?? []
  }

  private serverFor(target: DeployTargetEntry): SshServerEntry | null {
    return this.getSettings().sshServers.find((s) => s.id === target.serverId) ?? null
  }

  /** Путь лежит в одном из маппингов цели (равен корню или внутри него). */
  private withinMappings(target: DeployTargetEntry, path: string): boolean {
    return target.mappings.some((m) => path === m.remote || path.startsWith(`${m.remote}/`))
  }

  private pfsFor(target: DeployTargetEntry): { pfs: SshProjectFs; server: SshServerEntry } | null {
    const server = this.serverFor(target)
    if (server === null) return null
    const ssh = this.ssh
    return { pfs: new SshProjectFs(() => ssh.sftp(server)), server }
  }

  /** Список файлов на хосте для дерева панели (path — в пределах маппингов цели). */
  async listDir(target: DeployTargetEntry, path: string): Promise<SshListDirResult> {
    if (typeof path !== 'string' || path.length === 0 || !this.withinMappings(target, path)) {
      return { ok: false, error: 'Path is outside deploy mappings', path, entries: [] }
    }
    const resolved = this.pfsFor(target)
    if (resolved === null) return { ok: false, error: 'SSH server not found in settings', path, entries: [] }
    try {
      const entries = await resolved.pfs.readdir(path)
      const sorted = entries
        .map((item) => ({ name: item.name, isDir: item.isDir }))
        .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))
      return { ok: true, error: null, path, entries: sorted }
    } catch (err) {
      return { ok: false, error: errorMessage(err), path, entries: [] }
    }
  }

  /** Переименование/перемещение на хосте (оба пути — в пределах маппингов цели). */
  async rename(target: DeployTargetEntry, from: string, to: string): Promise<SshOpResult> {
    if (!this.withinMappings(target, from) || !this.withinMappings(target, to)) {
      return { ok: false, error: 'Path is outside deploy mappings' }
    }
    const resolved = this.pfsFor(target)
    if (resolved === null) return { ok: false, error: 'SSH server not found in settings' }
    try {
      await resolved.pfs.rename(from, to)
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  /** Удаление файла или каталога (рекурсивно) на хосте. */
  async remove(target: DeployTargetEntry, path: string): Promise<SshOpResult> {
    if (!this.withinMappings(target, path)) return { ok: false, error: 'Path is outside deploy mappings' }
    const resolved = this.pfsFor(target)
    if (resolved === null) return { ok: false, error: 'SSH server not found in settings' }
    try {
      await resolved.pfs.rm(path)
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  /** Чтение файла с хоста для редактора (path — в пределах маппингов цели). */
  async readFile(target: DeployTargetEntry, path: string): Promise<FileReadResult> {
    if (!this.withinMappings(target, path)) return { ok: false, error: 'Path is outside deploy mappings', content: '' }
    const resolved = this.pfsFor(target)
    if (resolved === null) return { ok: false, error: 'SSH server not found in settings', content: '' }
    try {
      const st = await resolved.pfs.stat(path)
      if (st === null || st.isDir) return { ok: false, error: 'Not a regular file', content: '' }
      if (st.size > MAX_EDIT_BYTES) return { ok: false, error: 'File is too large to edit', content: '' }
      const buffer = await resolved.pfs.readFile(path)
      if (buffer.includes(0)) return { ok: false, error: 'Binary file cannot be edited', content: '' }
      return { ok: true, error: null, content: buffer.toString('utf8') }
    } catch (err) {
      return { ok: false, error: errorMessage(err), content: '' }
    }
  }

  /** Запись файла на хост из редактора (path — в пределах маппингов цели). */
  async writeFile(target: DeployTargetEntry, path: string, content: string): Promise<SshOpResult> {
    if (!this.withinMappings(target, path)) return { ok: false, error: 'Path is outside deploy mappings' }
    const resolved = this.pfsFor(target)
    if (resolved === null) return { ok: false, error: 'SSH server not found in settings' }
    try {
      await resolved.pfs.writeFile(path, content)
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  /** Права доступа файла/каталога на хосте (mode — octal-биты без типа). */
  async chmod(target: DeployTargetEntry, path: string, mode: number): Promise<SshOpResult> {
    if (!this.withinMappings(target, path)) return { ok: false, error: 'Path is outside deploy mappings' }
    const resolved = this.pfsFor(target)
    if (resolved === null) return { ok: false, error: 'SSH server not found in settings' }
    try {
      const sftp = await this.ssh.sftp(resolved.server)
      await new Promise<void>((resolve, reject) => sftp.chmod(path, mode, (err) => (err ? reject(err) : resolve())))
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  /** Стат файла/каталога на хосте (для диалога прав и сравнения). */
  async statEntry(target: DeployTargetEntry, path: string): Promise<DeployStatResult> {
    if (!this.withinMappings(target, path)) return { ok: false, error: 'Path is outside deploy mappings', isDir: false, size: 0, mode: 0 }
    const resolved = this.pfsFor(target)
    if (resolved === null) return { ok: false, error: 'SSH server not found in settings', isDir: false, size: 0, mode: 0 }
    try {
      const sftp = await this.ssh.sftp(resolved.server)
      const st = await new Promise<{ isDirectory(): boolean; size?: number; mode?: number }>((resolve, reject) =>
        sftp.stat(path, (err, s) => (err ? reject(err) : resolve(s)))
      )
      return { ok: true, error: null, isDir: st.isDirectory(), size: Number(st.size ?? 0), mode: Number(st.mode ?? 0) & 0o7777 }
    } catch (err) {
      return { ok: false, error: errorMessage(err), isDir: false, size: 0, mode: 0 }
    }
  }

  /** Upload Here: локальный файл/папку по обратному маппингу грузим в удалённый путь (перезапись). */
  async uploadHere(project: ProjectEntry, target: DeployTargetEntry, remotePath: string): Promise<DeployOpResult> {
    if (!this.withinMappings(target, remotePath)) return { ok: false, error: 'Path is outside deploy mappings', uploaded: 0, deleted: 0 }
    const rel = reverseMapDeployPath(target.mappings, remotePath)
    const abs = rel !== null ? resolveWithinRootHost(project.dir, rel) : null
    if (rel === null || abs === null) return { ok: false, error: 'No local mapping for this path', uploaded: 0, deleted: 0 }
    if (isDeployExcluded(target.exclusions, rel)) return { ok: false, error: 'Path is excluded from sync', uploaded: 0, deleted: 0 }
    const resolved = this.pfsFor(target)
    if (resolved === null) return { ok: false, error: 'SSH server not found in settings', uploaded: 0, deleted: 0 }
    try {
      const st = await fs.stat(abs)
      const sftp = await this.ssh.sftp(resolved.server)
      const ctx = { project, target }
      const uploaded = st.isFile() ? await this.putFile(sftp, abs, remotePath, ctx) : await this.putDir(sftp, abs, remotePath, rel, target.exclusions, ctx)
      return { ok: true, error: null, uploaded, deleted: 0 }
    } catch (err) {
      return { ok: false, error: errorMessage(err), uploaded: 0, deleted: 0 }
    }
  }

  /** Download from Here: удалённый файл/папку скачиваем в локальный путь по обратному маппингу (перезапись). */
  async downloadHere(project: ProjectEntry, target: DeployTargetEntry, remotePath: string): Promise<DeployOpResult> {
    if (!this.withinMappings(target, remotePath)) return { ok: false, error: 'Path is outside deploy mappings', uploaded: 0, deleted: 0 }
    const rel = reverseMapDeployPath(target.mappings, remotePath)
    const abs = rel !== null ? resolveWithinRootHost(project.dir, rel) : null
    if (rel === null || abs === null) return { ok: false, error: 'No local mapping for this path', uploaded: 0, deleted: 0 }
    if (isDeployExcluded(target.exclusions, rel)) return { ok: false, error: 'Path is excluded from sync', uploaded: 0, deleted: 0 }
    const resolved = this.pfsFor(target)
    if (resolved === null) return { ok: false, error: 'SSH server not found in settings', uploaded: 0, deleted: 0 }
    try {
      const sftp = await this.ssh.sftp(resolved.server)
      const st = await new Promise<{ isDirectory(): boolean }>((resolve, reject) =>
        sftp.stat(remotePath, (err, s) => (err ? reject(err) : resolve(s)))
      )
      const ctx = { project, target }
      const downloaded = st.isDirectory() ? await this.getDir(sftp, remotePath, abs, rel, target.exclusions, ctx) : await this.getFile(sftp, remotePath, abs, ctx)
      return { ok: true, error: null, uploaded: downloaded, deleted: 0 }
    } catch (err) {
      return { ok: false, error: errorMessage(err), uploaded: 0, deleted: 0 }
    }
  }

  /** Копирование файла/каталога на сервере (from/to — в пределах маппингов цели). */
  async copyPath(target: DeployTargetEntry, from: string, to: string): Promise<SshOpResult> {
    if (!this.withinMappings(target, from) || !this.withinMappings(target, to)) {
      return { ok: false, error: 'Path is outside deploy mappings' }
    }
    const resolved = this.pfsFor(target)
    if (resolved === null) return { ok: false, error: 'SSH server not found in settings' }
    try {
      await this.copyRemote(resolved.pfs, from, to)
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  private async putFile(sftp: SFTPWrapper, localPath: string, remotePath: string, ctx: JournalCtx): Promise<number> {
    try {
      await this.mkdirp(sftp, posix.dirname(remotePath))
      await this.sftpWriteFile(sftp, localPath, remotePath)
      this.journal(ctx, 'upload', localPath, remotePath, true, null, 'manual')
      return 1
    } catch (err) {
      this.journal(ctx, 'upload', localPath, remotePath, false, errorMessage(err), 'manual')
      throw err
    }
  }

  private async putDir(sftp: SFTPWrapper, localDir: string, remoteDir: string, relBase: string, exclusions: string[] | undefined, ctx: JournalCtx): Promise<number> {
    let count = 0
    await this.mkdirp(sftp, remoteDir)
    for (const item of await fs.readdir(localDir, { withFileTypes: true })) {
      const rel = relBase === '' ? item.name : `${relBase}/${item.name}`
      if (isDeployExcluded(exclusions, rel)) continue
      const local = joinPath(localDir, item.name)
      const remote = `${remoteDir}/${item.name}`
      count += item.isDirectory() ? await this.putDir(sftp, local, remote, rel, exclusions, ctx) : await this.putFile(sftp, local, remote, ctx)
    }
    return count
  }

  private async getFile(sftp: SFTPWrapper, remotePath: string, localPath: string, ctx: JournalCtx): Promise<number> {
    try {
      await fs.mkdir(dirnamePath(localPath), { recursive: true })
      await new Promise<void>((resolve, reject) => sftp.fastGet(remotePath, localPath, (err) => (err ? reject(err) : resolve())))
      this.journal(ctx, 'download', localPath, remotePath, true, null, 'manual')
      return 1
    } catch (err) {
      this.journal(ctx, 'download', localPath, remotePath, false, errorMessage(err), 'manual')
      throw err
    }
  }

  private async getDir(sftp: SFTPWrapper, remoteDir: string, localDir: string, relBase: string, exclusions: string[] | undefined, ctx: JournalCtx): Promise<number> {
    let count = 0
    await fs.mkdir(localDir, { recursive: true })
    const items = await new Promise<{ filename: string; attrs: { isDirectory(): boolean } }[]>((resolve, reject) =>
      sftp.readdir(remoteDir, (err, list) => (err ? reject(err) : resolve(list as never)))
    )
    for (const item of items) {
      const rel = relBase === '' ? item.filename : `${relBase}/${item.filename}`
      if (isDeployExcluded(exclusions, rel)) continue
      const remote = `${remoteDir}/${item.filename}`
      const local = joinPath(localDir, item.filename)
      count += item.attrs.isDirectory() ? await this.getDir(sftp, remote, local, rel, exclusions, ctx) : await this.getFile(sftp, remote, local, ctx)
    }
    return count
  }

  /** Сравнение локального файла/папки с внешним хостом (PHPStorm Sync With Deployed).
   *  relPath — rel от корня проекта ('' = весь проект); возвращает только различающиеся строки. */
  async compare(project: ProjectEntry, target: DeployTargetEntry, relPath: string): Promise<DeployCompareResult> {
    const empty: DeployCompareResult = { ok: false, error: null, rootRel: relPath, remoteRoot: '', rows: [] }
    const remoteRoot = mapDeployPath(target.mappings, relPath)
    if (remoteRoot === null) return { ...empty, error: 'Path is outside deploy mappings' }
    if (isDeployExcluded(target.exclusions, relPath)) return { ...empty, error: 'Path is excluded from sync' }
    const absRoot = resolveWithinRootHost(project.dir, relPath)
    if (absRoot === null) return { ...empty, error: 'Path is outside project directory' }
    const resolved = this.pfsFor(target)
    if (resolved === null) return { ...empty, error: 'SSH server not found in settings' }
    try {
      const localSt = await fs.stat(absRoot)
      const remoteSt = await resolved.pfs.stat(remoteRoot)
      if (remoteSt === null) return { ...empty, error: `Remote folder not found: ${remoteRoot}` }
      if (localSt.isFile() === remoteSt.isDir) {
        return { ...empty, error: 'Local and remote entries have different types (file vs folder)' }
      }
      const counter = { count: 0 }
      const local = new Map<string, WalkEntry>()
      const remote = new Map<string, WalkEntry>()
      // Канонические пути уже посещённых папок — guard от петель симлинков.
      const visited = new Set<string>()
      try {
        visited.add(await fs.realpath(absRoot))
      } catch {
        // корень без realpath — guard работает только для ссылок внутри
      }
      const remoteReal = await resolved.pfs.realpath(remoteRoot)
      if (remoteReal !== null) visited.add(remoteReal)
      if (localSt.isFile()) {
        local.set('', { isDir: false, size: localSt.size, mtimeMs: localSt.mtimeMs })
        remote.set('', { isDir: false, size: remoteSt.size, mtimeMs: remoteSt.mtimeMs })
      } else {
        await this.walkLocal(absRoot, '', local, counter, visited, target.exclusions, relPath)
        if (counter.count > MAX_COMPARE_ENTRIES) return { ...empty, error: 'Too many files to compare' }
        await this.walkRemote(resolved.pfs, remoteRoot, '', remote, counter, visited, target.exclusions, relPath)
        if (counter.count > MAX_COMPARE_ENTRIES) return { ...empty, error: 'Too many files to compare' }
      }
      const rows = await this.mergeCompareRows(local, remote, absRoot, remoteRoot, resolved.pfs)
      // path в строках — rel от корня проекта (guard'ы syncApply и чтение для diff в renderer).
      for (const row of rows) {
        if (relPath === '') continue
        row.path = row.path === '' ? relPath : `${relPath}/${row.path}`
      }
      rows.sort((a, b) => a.path.localeCompare(b.path))
      return { ok: true, error: null, rootRel: relPath, remoteRoot, rows }
    } catch (err) {
      return { ...empty, error: errorMessage(err) }
    }
  }

  /** Пакетное применение операций синхронизации; пути — rel от корня проекта внутри сравниваемого корня. */
  async syncApply(project: ProjectEntry, target: DeployTargetEntry, rootRel: string, items: DeploySyncApplyItem[]): Promise<DeploySyncApplyResult> {
    const result: DeploySyncApplyResult = { ok: true, error: null, uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, failures: [] }
    const remoteRoot = mapDeployPath(target.mappings, rootRel)
    if (remoteRoot === null) return { ...result, ok: false, error: 'Path is outside deploy mappings' }
    const absRoot = resolveWithinRootHost(project.dir, rootRel)
    if (absRoot === null) return { ...result, ok: false, error: 'Path is outside project directory' }
    const resolved = this.pfsFor(target)
    if (resolved === null) return { ...result, ok: false, error: 'SSH server not found in settings' }
    for (const item of items) {
      if (item.op === 'none') continue
      const withinRoot = rootRel === '' || item.path === rootRel || item.path.startsWith(`${rootRel}/`)
      if (!withinRoot || mapDeployPath(target.mappings, item.path) === null) {
        result.failures.push(`${item.path}: path is outside the compared root or deploy mappings`)
        continue
      }
      if (isDeployExcluded(target.exclusions, item.path)) {
        result.failures.push(`${item.path}: path is excluded from sync`)
        continue
      }
      try {
        await this.applyOne(project, target, resolved.pfs, item, result)
      } catch (err) {
        result.failures.push(`${item.path}: ${errorMessage(err)}`)
      }
    }
    result.ok = result.failures.length === 0
    result.error = result.failures.length > 0 ? `${result.failures.length} operation(s) failed` : null
    return result
  }

  private async applyOne(project: ProjectEntry, target: DeployTargetEntry, pfs: SshProjectFs, item: DeploySyncApplyItem, result: DeploySyncApplyResult): Promise<void> {
    const remote = mapDeployPath(target.mappings, item.path)
    const abs = resolveWithinRootHost(project.dir, item.path)
    if (remote === null || abs === null) throw new Error('Path is outside deploy mappings')
    const server = this.serverFor(target)
    if (server === null) throw new Error('SSH server not found in settings')
    const sftp = await this.ssh.sftp(server)
    switch (item.op) {
      case 'upload': {
        const st = await fs.stat(abs)
        if (st.isFile()) await this.putFile(sftp, abs, remote, { project, target })
        else await this.putDir(sftp, abs, remote, item.path, target.exclusions, { project, target })
        result.uploaded++
        break
      }
      case 'download': {
        const st = await new Promise<{ isDirectory(): boolean }>((resolve, reject) =>
          sftp.stat(remote, (err, s) => (err ? reject(err) : resolve(s)))
        )
        if (st.isDirectory()) await this.getDir(sftp, remote, abs, item.path, target.exclusions, { project, target })
        else await this.getFile(sftp, remote, abs, { project, target })
        result.downloaded++
        break
      }
      case 'delete-remote':
        try {
          await pfs.rm(remote)
          this.journal({ project, target }, 'delete', abs, remote, true, null, 'manual')
        } catch (err) {
          this.journal({ project, target }, 'delete', abs, remote, false, errorMessage(err), 'manual')
          throw err
        }
        result.deletedRemote++
        break
      case 'delete-local':
        await fs.rm(abs, { recursive: true, force: true })
        result.deletedLocal++
        break
    }
  }

  /** Ссылка трактуется по цели: на папку — рекурсивный обход (с guard'ом от петель), на файл —
   *  сравнение как файла, битая — пропуск. */
  private async walkLocal(absDir: string, relPrefix: string, out: Map<string, WalkEntry>, counter: { count: number }, visited: Set<string>, exclusions: string[] | undefined, rootRel: string): Promise<void> {
    for (const item of await fs.readdir(absDir, { withFileTypes: true })) {
      if (COMPARE_IGNORED.has(item.name)) continue
      const rel = relPrefix === '' ? item.name : `${relPrefix}/${item.name}`
      if (isDeployExcluded(exclusions, rootRel === '' ? rel : `${rootRel}/${rel}`)) continue
      if (++counter.count > MAX_COMPARE_ENTRIES) return
      const abs = joinPath(absDir, item.name)
      if (item.isSymbolicLink()) {
        try {
          const st = await fs.stat(abs)
          if (st.isDirectory()) {
            const real = await fs.realpath(abs)
            if (visited.has(real)) continue
            visited.add(real)
            out.set(rel, { isDir: true, size: 0, mtimeMs: 0 })
            await this.walkLocal(abs, rel, out, counter, visited, exclusions, rootRel)
          } else {
            out.set(rel, { isDir: false, size: st.size, mtimeMs: st.mtimeMs })
          }
        } catch {
          continue
        }
      } else if (item.isDirectory()) {
        out.set(rel, { isDir: true, size: 0, mtimeMs: 0 })
        await this.walkLocal(abs, rel, out, counter, visited, exclusions, rootRel)
      } else {
        try {
          const st = await fs.stat(abs)
          out.set(rel, { isDir: false, size: st.size, mtimeMs: st.mtimeMs })
        } catch {
          out.set(rel, { isDir: false, size: 0, mtimeMs: 0 })
        }
      }
    }
  }

  private async walkRemote(pfs: SshProjectFs, remoteDir: string, relPrefix: string, out: Map<string, WalkEntry>, counter: { count: number }, visited: Set<string>, exclusions: string[] | undefined, rootRel: string): Promise<void> {
    for (const item of await pfs.readdir(remoteDir)) {
      if (COMPARE_IGNORED.has(item.name)) continue
      const rel = relPrefix === '' ? item.name : `${relPrefix}/${item.name}`
      if (isDeployExcluded(exclusions, rootRel === '' ? rel : `${rootRel}/${rel}`)) continue
      if (++counter.count > MAX_COMPARE_ENTRIES) return
      if (item.isDir) {
        out.set(rel, { isDir: true, size: 0, mtimeMs: 0 })
        await this.walkRemote(pfs, `${remoteDir}/${item.name}`, rel, out, counter, visited, exclusions, rootRel)
      } else if (item.isSymlink === true) {
        // Атрибуты READDIR — lstat ссылки; stat разрешает цель: папка — обход, файл — сравнение, битая — пропуск.
        const target = await pfs.stat(`${remoteDir}/${item.name}`)
        if (target === null) continue
        if (target.isDir) {
          const real = await pfs.realpath(`${remoteDir}/${item.name}`)
          if (real === null || visited.has(real)) continue
          visited.add(real)
          out.set(rel, { isDir: true, size: 0, mtimeMs: 0 })
          await this.walkRemote(pfs, `${remoteDir}/${item.name}`, rel, out, counter, visited, exclusions, rootRel)
        } else {
          out.set(rel, { isDir: false, size: target.size, mtimeMs: target.mtimeMs })
        }
      } else {
        out.set(rel, { isDir: false, size: item.size, mtimeMs: item.mtimeMs })
      }
    }
  }

  /** Слияние двух деревьев: только файлы и только различия. Файлы на обеих сторонах — по размеру,
   *  при равенстве — по содержимому (md5). Папки в список не попадают: односторонняя папка видна
   *  через свои файлы, пустые папки не видны вовсе. */
  private async mergeCompareRows(local: Map<string, WalkEntry>, remote: Map<string, WalkEntry>, absRoot: string, remoteRoot: string, pfs: SshProjectFs): Promise<DeployCompareRow[]> {
    const paths = new Set([...local.keys(), ...remote.keys()])
    const rows: DeployCompareRow[] = []
    for (const path of paths) {
      const l = local.get(path)
      const r = remote.get(path)
      if (l?.isDir === true || r?.isDir === true) continue
      if (l !== undefined && r !== undefined && await this.filesEqual(absRoot, remoteRoot, path, pfs, l, r)) continue
      rows.push({
        path,
        localSize: l?.size ?? null,
        localMtime: l?.mtimeMs ?? null,
        remoteSize: r?.size ?? null,
        remoteMtime: r?.mtimeMs ?? null,
        status: l === undefined ? 'remote-only' : r === undefined ? 'local-only' : 'differ'
      })
    }
    return rows
  }

  private async filesEqual(absRoot: string, remoteRoot: string, rel: string, pfs: SshProjectFs, l: WalkEntry, r: WalkEntry): Promise<boolean> {
    if (l.size !== r.size) return false
    if (l.size > MAX_HASH_BYTES) return true
    try {
      const [localBuf, remoteBuf] = await Promise.all([fs.readFile(joinPath(absRoot, rel)), pfs.readFile(`${remoteRoot}/${rel}`)])
      return md5(localBuf) === md5(remoteBuf)
    } catch {
      return false
    }
  }

  private async copyRemote(pfs: SshProjectFs, from: string, to: string): Promise<void> {
    const st = await pfs.stat(from)
    if (st === null) throw new Error(`Remote file not found: ${from}`)
    if (!st.isDir) {
      await pfs.writeFile(to, await pfs.readFile(from))
      return
    }
    await pfs.mkdir(to, { recursive: true })
    for (const entry of await pfs.readdir(from)) {
      await this.copyRemote(pfs, `${from}/${entry.name}`, `${to}/${entry.name}`)
    }
  }

  /** Проверка подключения: коннект + существование папок маппинга на сервере. */
  async test(target: DeployTargetEntry): Promise<DeployOpResult & { ok: boolean }> {
    const server = this.serverFor(target)
    if (server === null) return { ok: false, error: 'SSH server not found in settings', uploaded: 0, deleted: 0 }
    try {
      const sftp = await this.ssh.sftp(server)
      for (const mapping of target.mappings) {
        const st = await new Promise<unknown>((resolve, reject) => sftp.stat(mapping.remote, (err, s) => (err ? reject(err) : resolve(s))))
        const isDir = typeof st === 'object' && st !== null && (st as { isDirectory?: () => boolean }).isDirectory?.() === true
        if (!isDir) return { ok: false, error: `Remote folder not found: ${mapping.remote}`, uploaded: 0, deleted: 0 }
      }
      return { ok: true, error: null, uploaded: 0, deleted: 0 }
    } catch (err) {
      return { ok: false, error: errorMessage(err), uploaded: 0, deleted: 0 }
    }
  }

  /** Запись из редактора (FileService.write): save-режим и auto+events грузят сразу. */
  async onLocalWrite(project: ProjectEntry, relPath: string): Promise<void> {
    const targets = this.targetsFor(project).filter(
      (t) => t.deployMode === 'save' || (t.deployMode === 'auto' && t.watchMode === 'events')
    )
    await this.uploadToTargets(project, targets, relPath)
  }

  /** Удаление из панели файлов: save-режим и auto+events удаляют на сервере (если включено). */
  async onLocalDelete(project: ProjectEntry, relPath: string): Promise<void> {
    const targets = this.targetsFor(project).filter(
      (t) => (t.deployMode === 'save' || (t.deployMode === 'auto' && t.watchMode === 'events')) && t.deleteRemote
    )
    for (const target of targets) {
      if (mapDeployPath(target.mappings, relPath) === null || isDeployExcluded(target.exclusions, relPath)) continue
      await this.deleteRemote(project, target, relPath)
    }
  }

  /** Репозитории проекта для обхода статусов: '' (корень, если он репозиторий) + вложенные;
   *  ни одного — корень (даст каноничную ошибку «not a git repository»). */
  private async gitRepoRels(project: ProjectEntry): Promise<string[]> {
    const repos = await this.git.repos(project)
    return repos.ok && repos.repos.length > 0 ? repos.repos.map((r) => r.rel) : ['']
  }

  /** Конец хода агента (auto+events): git status → upload M/A/untracked, delete D.
   *  Статус берётся по каждому репозиторию проекта (корень + вложенные). */
  async onTurnEnd(project: ProjectEntry): Promise<DeployOpResult> {
    const targets = this.targetsFor(project).filter((t) => t.deployMode === 'auto' && t.watchMode === 'events')
    if (targets.length === 0) return { ok: true, error: null, uploaded: 0, deleted: 0 }
    let uploaded = 0
    let deleted = 0
    let firstError: string | null = null
    let sawStatus = false
    for (const repo of await this.gitRepoRels(project)) {
      const status = await this.git.status(project, repo.length > 0 ? repo : undefined)
      if (!status.ok || status.status === null) continue
      sawStatus = true
      for (const entry of status.status.entries) {
        const deletedLocally = entry.index === 'D' || entry.worktree === 'D'
        for (const target of targets) {
          if (deletedLocally) {
            if (!target.deleteRemote) continue
            for (const rel of [entry.path, entry.origPath ?? '']) {
              if (rel.length === 0 || mapDeployPath(target.mappings, rel) === null || isDeployExcluded(target.exclusions, rel)) continue
              if (await this.deleteRemote(project, target, rel)) deleted++
            }
          } else {
            if (mapDeployPath(target.mappings, entry.path) === null || isDeployExcluded(target.exclusions, entry.path)) continue
            if (await this.uploadOne(project, target, entry.path)) uploaded++
            else firstError ??= `Upload failed: ${entry.path}`
          }
        }
      }
    }
    if (!sawStatus) {
      const status = await this.git.status(project)
      return { ok: false, error: status.error, uploaded: 0, deleted: 0 }
    }
    return { ok: firstError === null, error: firstError, uploaded, deleted }
  }

  /** Переключение ветки (auto+events): дифф HEAD@{1}..HEAD + git status (stash pop и пр.). */
  async onCheckout(project: ProjectEntry): Promise<DeployOpResult> {
    const targets = this.targetsFor(project).filter((t) => t.deployMode === 'auto' && t.watchMode === 'events')
    if (targets.length === 0) return { ok: true, error: null, uploaded: 0, deleted: 0 }
    let uploaded = 0
    let deleted = 0
    let firstError: string | null = null
    const apply = async (rel: string, deletedLocally: boolean): Promise<void> => {
      for (const target of targets) {
        if (mapDeployPath(target.mappings, rel) === null || isDeployExcluded(target.exclusions, rel)) continue
        if (deletedLocally) {
          if (!target.deleteRemote) continue
          if (await this.deleteRemote(project, target, rel)) deleted++
        } else {
          if (await this.uploadOne(project, target, rel)) uploaded++
          else firstError ??= `Upload failed: ${rel}`
        }
      }
    }
    const diff = await this.git.nameStatusDiff(project, 'HEAD@{1}', 'HEAD')
    for (const item of diff) {
      if (item.status.startsWith('D')) await apply(item.path, true)
      else {
        await apply(item.path, false)
        if (item.origPath !== undefined && item.status.startsWith('R')) await apply(item.origPath, true)
      }
    }
    const statusRepos = await this.gitRepoRels(project)
    for (const repo of statusRepos) {
      const status = await this.git.status(project, repo.length > 0 ? repo : undefined)
      if (!status.ok || status.status === null) continue
      for (const entry of status.status.entries) {
        const deletedLocally = entry.index === 'D' || entry.worktree === 'D'
        if (deletedLocally) {
          for (const rel of [entry.path, entry.origPath ?? '']) {
            if (rel.length === 0) continue
            await apply(rel, true)
          }
        } else {
          await apply(entry.path, false)
        }
      }
    }
    return { ok: firstError === null, error: firstError, uploaded, deleted }
  }

  /** Вотчеры auto+watcher целей приводятся к текущим настройкам (вызов после settings:set и на старте). */
  syncWatchers(): void {
    const settings = this.getSettings()
    const wanted = new Map<string, { project: ProjectEntry; roots: Set<string>; polling: boolean }>()
    for (const project of settings.projects) {
      if (project.kind === 'ssh') continue
      const targets = (settings.projectDeployTargets[projectKeyOf(project)] ?? []).filter(
        (t) => t.deployMode === 'auto' && t.watchMode === 'watcher'
      )
      if (targets.length === 0) continue
      const roots = new Set<string>()
      for (const target of targets) {
        for (const mapping of target.mappings) {
          const abs = resolveWithinRootHost(project.dir, mapping.local)
          if (abs !== null) roots.add(abs)
        }
      }
      if (roots.size === 0) continue
      wanted.set(projectKeyOf(project), { project, roots, polling: project.kind === 'wsl' })
    }
    for (const [key, state] of this.states) {
      if ((state.watcher !== null || state.poller !== null) && !wanted.has(key)) this.stopWatching(state)
    }
    for (const [key, plan] of wanted) {
      const existing = this.states.get(key)
      if (existing !== undefined && existing.poller !== null) {
        if (sameRoots(existing.poller.roots, plan.roots)) continue
        this.stopWatching(existing)
      }
      if (existing !== undefined && existing.watcher !== null) continue
      const fresh = this.state(plan.project)
      // WSL UNC: chokidar/readdirp ломаются на симлинках (lstat = EISDIR гасит весь скан
      // каталога) — сканируем сами; native — chokidar с событиями.
      if (plan.polling) {
        this.startPoller(plan.project, fresh, plan.roots)
        continue
      }
      const watcher = chokidar.watch([...plan.roots], {
        ignoreInitial: true,
        ignored: WATCHER_IGNORES,
        ...(plan.polling ? { usePolling: true, interval: WSL_POLL_INTERVAL_MS } : {})
      })
      // chokidar давит не все ошибки lstat (EISDIR на симлинках через UNC WSL); без слушателя
      // 'error' EventEmitter роняет main-процесс. Файл с ошибкой просто не деплоится вотчером.
      let errorLogged = false
      watcher.on('error', (err) => {
        if (!errorLogged) {
          errorLogged = true
          console.error(`[deploy] watcher error suppressed: ${errorMessage(err)}`)
        }
      })
      watcher.on('all', (event, hostPath) => {
        const rel = this.relOf(plan.project, hostPath)
        if (rel === null) return
        if (event === 'add' || event === 'change') fresh.pending.set(rel, 'up')
        else if (event === 'unlink') fresh.pending.set(rel, 'del')
        else if (event === 'unlinkDir') fresh.pending.set(rel, 'del')
        else return
        this.scheduleFlush(plan.project, fresh)
      })
      fresh.watcher = watcher
    }
  }

  private startPoller(project: ProjectEntry, state: ProjectState, roots: Set<string>): void {
    const poller: Poller = { timer: null as unknown as NodeJS.Timeout, roots, snapshot: null, snapshotSource: null, scanning: false }
    poller.timer = setInterval(() => void this.pollOnce(project, state), WSL_POLL_INTERVAL_MS)
    poller.timer.unref()
    state.poller = poller
    void this.pollOnce(project, state)
  }

  /** Поллер WSL-проектов: скан дерева через find внутри дистрибутива (обход 41k файлов по UNC
   *  занимает ~45с и делал детекцию минутной; find в WSL — ~0.5с), при недоступности wsl.exe —
   *  readdir(withFileTypes) без lstat (симлинки через UNC WSL роняют lstat с EISDIR). Diff по
   *  mtime против прошлого снимка; первый скан или смена источника — базлайн без событий. */
  private async pollOnce(project: ProjectEntry, state: ProjectState): Promise<void> {
    const poller = state.poller
    if (poller === null || poller.scanning) return
    poller.scanning = true
    try {
      const next = new Map<string, number>()
      let source: 'wsl' | 'unc' = 'unc'
      let allWsl = poller.roots.size > 0
      for (const root of poller.roots) {
        if (!(await this.scanRootViaWsl(root, next))) {
          allWsl = false
          break
        }
      }
      if (allWsl) {
        source = 'wsl'
      } else {
        next.clear()
        for (const root of poller.roots) await this.scanDir(root, '', next)
      }
      const prev = poller.snapshot
      const prevSource = poller.snapshotSource
      poller.snapshot = next
      poller.snapshotSource = source
      if (prev === null || prevSource !== source) return
      for (const [rel, mtime] of next) {
        if (prev.get(rel) !== mtime) state.pending.set(rel, 'up')
      }
      for (const rel of prev.keys()) {
        if (!next.has(rel)) state.pending.set(rel, 'del')
      }
      if (state.pending.size > 0) this.scheduleFlush(project, state)
    } finally {
      poller.scanning = false
    }
  }

  /** Скан корня через find внутри WSL-дистрибутива. false — wsl.exe недоступен (нет дистрибутива,
   *  ошибка spawn, таймаут): вызывающий пересканирует всё через UNC. */
  private scanRootViaWsl(root: string, out: Map<string, number>): Promise<boolean> {
    const parsed = parseWslUnc(root)
    if (parsed === null) return Promise.resolve(false)
    const wslPath = parsed.wslPath.replace(/\/+$/, '') || '/'
    return new Promise((resolve) => {
      const child = spawn('wsl.exe', ['-d', parsed.distro, '--exec', 'find', wslPath, '-type', 'f', '-printf', WSL_FIND_FORMAT], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      const chunks: Buffer[] = []
      let finished = false
      let timer: NodeJS.Timeout | null = null
      const finish = (ok: boolean): void => {
        if (finished) return
        finished = true
        if (timer !== null) clearTimeout(timer)
        resolve(ok)
      }
      timer = setTimeout(() => {
        child.kill()
        finish(false)
      }, WSL_SCAN_TIMEOUT_MS)
      child.on('error', () => finish(false))
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
      child.on('close', (code) => {
        // 1 — часть поддеревьев не прочитана (нет доступа), частичный вывод годится
        if (code !== 0 && code !== 1) return finish(false)
        for (const record of Buffer.concat(chunks).toString('utf8').split('\u001e')) {
          const sep = record.indexOf('\u001f')
          if (sep <= 0) continue
          const mtime = Number.parseFloat(record.slice(0, sep))
          const path = record.slice(sep + 1)
          if (!Number.isFinite(mtime)) continue
          // rel от корня; сам корень-файл (rel '') не деплоится — как в UNC-обходе
          const rel = path === wslPath ? '' : path.startsWith(`${wslPath}/`) ? path.slice(wslPath.length + 1) : null
          if (rel === null || rel.length === 0) continue
          out.set(rel, Math.round(mtime * 1000))
        }
        finish(true)
      })
    })
  }

  private async scanDir(absDir: string, relPrefix: string, out: Map<string, number>): Promise<void> {
    let items: Dirent[]
    try {
      items = await fs.readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      if (COMPARE_IGNORED.has(item.name)) continue
      const rel = relPrefix === '' ? item.name : `${relPrefix}/${item.name}`
      const abs = joinPath(absDir, item.name)
      if (item.isDirectory()) {
        try {
          out.set(rel, (await fs.stat(abs)).mtimeMs)
        } catch {
          // исчез во время скана — дети тоже не попадут
        }
        await this.scanDir(abs, rel, out)
        continue
      }
      if (!item.isFile()) continue
      try {
        out.set(rel, (await fs.stat(abs)).mtimeMs)
      } catch {
        // исчез во время скана
      }
    }
  }

  private stopWatching(state: ProjectState): void {
    if (state.watcher !== null) {
      void state.watcher.close().catch(() => {})
      state.watcher = null
    }
    if (state.poller !== null) {
      clearInterval(state.poller.timer)
      state.poller = null
    }
    if (state.timer !== null) clearTimeout(state.timer)
    state.timer = null
    state.pending.clear()
  }

  dispose(): void {
    for (const state of this.states.values()) this.stopWatching(state)
    this.states.clear()
  }

  private relOf(project: ProjectEntry, hostPath: string): string | null {
    const rel =
      process.platform === 'win32'
        ? win32.relative(win32.normalize(project.dir), hostPath).replace(/\\/g, '/')
        : posix.relative(posix.normalize(project.dir), hostPath)
    if (rel.length === 0 || rel.startsWith('..') || win32.isAbsolute(rel)) return null
    return rel
  }

  private scheduleFlush(project: ProjectEntry, state: ProjectState): void {
    if (state.timer !== null) return
    state.timer = setTimeout(() => {
      state.timer = null
      void this.flush(project, state)
    }, DEBOUNCE_MS)
    state.timer.unref()
  }

  private async flush(project: ProjectEntry, state: ProjectState): Promise<void> {
    if (state.busy) {
      this.scheduleFlush(project, state)
      return
    }
    state.busy = true
    try {
      const targets = this.targetsFor(project).filter((t) => t.deployMode === 'auto' && t.watchMode === 'watcher')
      if (targets.length === 0) {
        state.pending.clear()
        return
      }
      while (state.pending.size > 0) {
        const batch = [...state.pending.entries()]
        state.pending.clear()
        for (const [rel, action] of batch) {
          for (const target of targets) {
            if (mapDeployPath(target.mappings, rel) === null || isDeployExcluded(target.exclusions, rel)) continue
            if (action === 'up') await this.uploadOne(project, target, rel)
            else if (target.deleteRemote) await this.deleteRemote(project, target, rel)
          }
        }
      }
    } finally {
      state.busy = false
    }
  }

  private async uploadToTargets(project: ProjectEntry, targets: DeployTargetEntry[], relPath: string): Promise<void> {
    for (const target of targets) {
      if (mapDeployPath(target.mappings, relPath) === null || isDeployExcluded(target.exclusions, relPath)) continue
      await this.uploadOne(project, target, relPath)
    }
  }

  private async uploadOne(project: ProjectEntry, target: DeployTargetEntry, relPath: string): Promise<boolean> {
    const server = this.serverFor(target)
    const abs = resolveWithinRootHost(project.dir, relPath)
    const remote = mapDeployPath(target.mappings, relPath)
    if (server === null || abs === null || remote === null) return false
    try {
      const st = await fs.stat(abs)
      if (!st.isFile()) return false
      const sftp = await this.ssh.sftp(server)
      await this.mkdirp(sftp, posix.dirname(remote))
      await this.sftpWriteFile(sftp, abs, remote)
      this.journal({ project, target }, 'upload', abs, remote, true, null, 'auto')
      return true
    } catch (err) {
      this.journal({ project, target }, 'upload', abs, remote, false, errorMessage(err), 'auto')
      return false
    }
  }

  private async deleteRemote(project: ProjectEntry, target: DeployTargetEntry, relPath: string): Promise<boolean> {
    const remote = mapDeployPath(target.mappings, relPath)
    const resolved = remote === null ? null : this.pfsFor(target)
    if (remote === null || resolved === null) return false
    const abs = resolveWithinRootHost(project.dir, relPath) ?? ''
    try {
      // pfs.rm: файл — unlink, каталог — рекурсивно (unlinkDir из вотчера, удаление папок).
      await resolved.pfs.rm(remote)
      this.journal({ project, target }, 'delete', abs, remote, true, null, 'auto')
      return true
    } catch (err) {
      this.journal({ project, target }, 'delete', abs, remote, false, errorMessage(err), 'auto')
      return false
    }
  }

  private async mkdirp(sftp: SFTPWrapper, dir: string): Promise<void> {
    const segments = dir.split('/').filter((s) => s.length > 0)
    let current = dir.startsWith('/') ? '' : '.'
    for (const segment of segments) {
      current = current === '' ? `/${segment}` : `${current}/${segment}`
      await new Promise<void>((resolve) => {
        sftp.mkdir(current, (err) => {
          if (err === null) {
            resolve()
            return
          }
          sftp.stat(current, () => {
            resolve()
          })
        })
      })
    }
  }

  private sftpWriteFile(sftp: SFTPWrapper, localPath: string, remotePath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      sftp.fastPut(localPath, remotePath, (err) => (err ? reject(err) : resolve()))
    })
  }
}
