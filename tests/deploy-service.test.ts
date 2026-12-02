/** DeployService: маппинг путей, санитайзеры целей, upload/delete против in-process ssh2-сервера,
 *  onTurnEnd/onCheckout по реальному git-репо, хук onCheckoutSuccess. */
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { Server as SshServer } from 'ssh2'
import { SshService } from '../src/main/ssh/ssh-service'
import { SshSecretsService } from '../src/main/ssh/secrets'
import { SshKnownHosts } from '../src/main/ssh/known-hosts'
import { GitService } from '../src/main/git/git-service'
import { DeployService, mapDeployPath } from '../src/main/deploy/deploy-service'
import { reverseMapDeployPath, isDeployExcluded, withDefaultDeployExclusions } from '../src/shared/deploy-paths'
import { mergeDeployTargets, mergeProjectDeployTargets, mergeDbConnections } from '../src/main/settings/settings-sanitize'
import type { DeployJournalEntry, DeployTargetEntry, ProjectEntry, Settings, SshServerEntry } from '../src/shared/ipc-contracts'

const USER = 'deploy'
const PASSWORD = 'deploy-pass'
const FAKE_HOME = '/home/deploy'

const { OPEN_MODE, STATUS_CODE } = createRequire(import.meta.url)('ssh2/lib/protocol/sftp') as {
  OPEN_MODE: Record<string, number>
  STATUS_CODE: Record<string, number>
}

interface FakeFile {
  data: Buffer
  mtime: number
}

/** Минимальный in-memory SSH-сервер: password-auth + SFTP (open/write/close/stat/mkdir/remove). */
class FakeSftpServer {
  readonly server: SshServer
  readonly files = new Map<string, FakeFile>()
  readonly dirs = new Set<string>(['/', FAKE_HOME])
  readonly modes = new Map<string, number>()
  /** Ссылка → цель (как на реальном сервере: READDIR отдаёт lstat-атрибуты, STAT разрешает цель). */
  readonly symlinks = new Map<string, string>()

  constructor(hostKeyPem: string) {
    this.server = new SshServer({ hostKeys: [hostKeyPem] }, (client) => {
      client.on('error', () => {})
      client.on('authentication', (ctx) => {
        if (ctx.method === 'password' && ctx.username === USER && ctx.password === PASSWORD) ctx.accept()
        else ctx.reject()
      })
      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept()
          session.on('sftp', (acceptSftp) => {
            this.handleSftp(acceptSftp())
          })
        })
      })
    })
  }

  listen(): Promise<number> {
    return new Promise((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address()
        resolve(typeof addr === 'object' && addr !== null ? addr.port : 0)
      })
    })
  }

  close(): void {
    this.server.close()
  }

  private attrs(path: string): { mode: number; size: number; mtime: number } | null {
    const override = this.modes.get(path)
    const link = this.symlinks.get(path)
    if (link !== undefined) return { mode: 0o120777, size: link.length, mtime: 1 }
    if (this.dirs.has(path)) return { mode: 0o040000 | (override ?? 0o755), size: 0, mtime: 1 }
    const file = this.files.get(path)
    if (file !== undefined) return { mode: 0o100000 | (override ?? 0o644), size: file.data.length, mtime: file.mtime }
    return null
  }

  /** Разрешение цепочки симлинков (до 10 прыжков); null — цель не существует или петля. */
  private resolve(path: string): string | null {
    let current = path
    for (let hop = 0; hop < 10; hop += 1) {
      const link = this.symlinks.get(current)
      if (link === undefined) return this.dirs.has(current) || this.files.has(current) ? current : null
      current = link
    }
    return null
  }

  private handleSftp(sftp: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on(event: string, listener: (...args: any[]) => void): unknown
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handle(reqid: number, handle: any): void
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    status(reqid: number, code: any): void
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data(reqid: number, buffer: any): void
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    attrs(reqid: number, attrs: any): void
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    name(reqid: number, items: any): void
  }): void {
    const handles = new Map<number, { path: string; write: boolean; read?: boolean }>()
    let nextHandle = 1
    const handleNum = (handle: Buffer): number => (Buffer.isBuffer(handle) && handle.length === 4 ? handle.readUInt32BE(0) : -1)
    const ok = (reqid: number): void => sftp.status(reqid, STATUS_CODE.OK)
    const fail = (reqid: number): void => sftp.status(reqid, STATUS_CODE.FAILURE)
    const noSuch = (reqid: number): void => sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)

    sftp.on('OPEN', (reqid: number, filename: string, flags: number) => {
      const isWrite = (flags & OPEN_MODE.WRITE) !== 0
      if (!isWrite) {
        const resolved = this.resolve(filename)
        if (resolved === null || !this.files.has(resolved)) {
          noSuch(reqid)
          return
        }
      }
      const handle = Buffer.alloc(4)
      handle.writeUInt32BE(nextHandle, 0)
      handles.set(nextHandle, { path: filename, write: isWrite })
      nextHandle += 1
      sftp.handle(reqid, handle)
    })
    sftp.on('WRITE', (reqid: number, handle: Buffer, offset: number, chunk: Buffer) => {
      const state = handles.get(handleNum(handle))
      if (state === undefined || !state.write) {
        fail(reqid)
        return
      }
      const existing = this.files.get(state.path) ?? { data: Buffer.alloc(0), mtime: 0 }
      const data = offset === 0 ? Buffer.from(chunk) : Buffer.concat([existing.data.subarray(0, offset), Buffer.from(chunk)])
      this.files.set(state.path, { data, mtime: Date.now() })
      ok(reqid)
    })
    sftp.on('READ', (reqid: number, handle: Buffer, offset: number, size: number) => {
      const state = handles.get(handleNum(handle))
      const file = state !== undefined ? this.files.get(this.resolve(state.path) ?? state.path) : undefined
      if (file === undefined) {
        fail(reqid)
        return
      }
      const chunk = file.data.subarray(offset, offset + size)
      if (chunk.length === 0) {
        sftp.status(reqid, STATUS_CODE.EOF)
        return
      }
      sftp.data(reqid, chunk)
    })
    sftp.on('CLOSE', (reqid: number) => ok(reqid))
    sftp.on('FSTAT', (reqid: number, handle: Buffer) => {
      const state = handles.get(handleNum(handle))
      const attrs = state !== undefined ? this.attrs(state.path) : null
      sftp.attrs(reqid, attrs ?? { mode: 0o100644, size: 0, mtime: 1 })
    })
    sftp.on('STAT', (reqid: number, path: string) => {
      const resolved = this.resolve(path)
      const attrs = resolved !== null ? this.attrs(resolved) : null
      if (attrs === null) noSuch(reqid)
      else sftp.attrs(reqid, attrs)
    })
    sftp.on('SETSTAT', (reqid: number, path: string, attrs: { mode?: number }) => {
      if (!this.files.has(path) && !this.dirs.has(path)) {
        noSuch(reqid)
        return
      }
      if (typeof attrs.mode === 'number') this.modes.set(path, attrs.mode & 0o7777)
      ok(reqid)
    })
    sftp.on('FSETSTAT', (reqid: number) => ok(reqid))
    sftp.on('MKDIR', (reqid: number, path: string) => {
      this.dirs.add(path)
      ok(reqid)
    })
    sftp.on('REMOVE', (reqid: number, path: string) => {
      if (this.files.delete(path)) ok(reqid)
      else noSuch(reqid)
    })
    sftp.on('OPENDIR', (reqid: number, path: string) => {
      const resolved = this.resolve(path)
      if (resolved === null || !this.dirs.has(resolved)) {
        noSuch(reqid)
        return
      }
      const handle = Buffer.alloc(4)
      handle.writeUInt32BE(nextHandle, 0)
      handles.set(nextHandle, { path: resolved, write: false })
      nextHandle += 1
      sftp.handle(reqid, handle)
    })
    sftp.on('READDIR', (reqid: number, handle: Buffer) => {
      const state = handles.get(handleNum(handle))
      const path = state?.path
      if (state === undefined || path === undefined || !this.dirs.has(path)) {
        noSuch(reqid)
        return
      }
      // Клиент ssh2 читает каталог до статуса EOF: первый READDIR — список, повторный — EOF.
      if (state.read) {
        sftp.status(reqid, STATUS_CODE.EOF)
        return
      }
      state.read = true
      const prefix = path === '/' ? '/' : `${path}/`
      const items: { filename: string; longname: string; attrs: { mode: number; size: number; mtime: number } }[] = []
      for (const dir of this.dirs) {
        if (dir !== path && dir.startsWith(prefix) && !dir.slice(prefix.length).includes('/')) {
          items.push({ filename: dir.slice(prefix.length), longname: dir, attrs: { mode: 0o040755, size: 0, mtime: 1 } })
        }
      }
      for (const name of this.files.keys()) {
        if (name.startsWith(prefix) && !name.slice(prefix.length).includes('/')) {
          const file = this.files.get(name)
          items.push({ filename: name.slice(prefix.length), longname: name, attrs: { mode: 0o100644, size: file?.data.length ?? 0, mtime: 1 } })
        }
      }
      for (const [link, target] of this.symlinks) {
        if (link.startsWith(prefix) && !link.slice(prefix.length).includes('/')) {
          items.push({ filename: link.slice(prefix.length), longname: link, attrs: { mode: 0o120777, size: target.length, mtime: 1 } })
        }
      }
      sftp.name(reqid, items)
    })
    sftp.on('RENAME', (reqid: number, from: string, to: string) => {
      const file = this.files.get(from)
      if (file !== undefined) {
        this.files.delete(from)
        this.files.set(to, file)
        ok(reqid)
        return
      }
      if (this.dirs.has(from)) {
        this.dirs.delete(from)
        this.dirs.add(to)
        ok(reqid)
        return
      }
      noSuch(reqid)
    })
    sftp.on('REALPATH', (reqid: number, path: string) => {
      const resolved = this.resolve(path)
      const name = resolved ?? path
      sftp.name(reqid, [{ filename: name, longname: name, attrs: { mode: 0o040755, size: 0, mtime: 1 } }])
    })
    sftp.on('RMDIR', (reqid: number, path: string) => {
      if (!this.dirs.has(path)) {
        noSuch(reqid)
        return
      }
      this.dirs.delete(path)
      ok(reqid)
    })
  }
}

const { privateKey: hostKeyPem } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = hostKeyPem.export({ type: 'pkcs1', format: 'pem' }).toString()

const dirs: string[] = []
let server: FakeSftpServer
let port = 0

beforeAll(async () => {
  server = new FakeSftpServer(pem)
  port = await server.listen()
})

afterAll(() => {
  server.close()
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // WSL UNC: lstat симлинка кидает EISDIR — недоконченная уборка в /tmp не критична
    }
  }
})

beforeEach(() => {
  server.files.clear()
  server.dirs.clear()
  server.modes.clear()
  server.symlinks.clear()
  server.dirs.add('/')
  server.dirs.add(FAKE_HOME)
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function makeServerEntry(id: string): SshServerEntry {
  return { id, name: 'srv', host: '127.0.0.1', port, user: USER, auth: 'password' }
}

function makeSettings(projects: ProjectEntry[], servers: SshServerEntry[], targets: Record<string, DeployTargetEntry[]>): Settings {
  return {
    sshServers: servers,
    projectDeployTargets: targets,
    projects
  } as unknown as Settings
}

function makeDeployService(opts: {
  projects: ProjectEntry[]
  servers: SshServerEntry[]
  targets: Record<string, DeployTargetEntry[]>
  secretsDir: string
}): { deploy: DeployService; git: GitService } {
  const secrets = new SshSecretsService(
    join(opts.secretsDir, 'ssh-secrets.json'),
    (value) => Buffer.from(value, 'utf8'),
    (buffer) => buffer.toString('utf8')
  )
  const ssh = new SshService(secrets, new SshKnownHosts(join(opts.secretsDir, 'ssh-known-hosts.json')))
  for (const s of opts.servers) ssh.setSecret(s.id, { password: PASSWORD })
  const git = new GitService(() => makeSettings(opts.projects, opts.servers, opts.targets))
  const deploy = new DeployService(() => makeSettings(opts.projects, opts.servers, opts.targets), ssh, git)
  return { deploy, git }
}

describe('mapDeployPath', () => {
  const mappings = [
    { local: 'src', remote: '/var/www/app' },
    { local: '', remote: '/var/www/root' }
  ]
  it('longest prefix wins, whole-project mapping is the fallback', () => {
    expect(mapDeployPath(mappings, 'src/a/b.ts')).toBe('/var/www/app/a/b.ts')
    expect(mapDeployPath(mappings, 'src')).toBe('/var/www/app')
    expect(mapDeployPath(mappings, 'docs/x.md')).toBe('/var/www/root/docs/x.md')
  })
  it('outside mappings → null', () => {
    expect(mapDeployPath([{ local: 'src', remote: '/srv' }], 'lib/x.ts')).toBeNull()
  })
})

describe('reverseMapDeployPath', () => {
  const mappings = [
    { local: 'src', remote: '/var/www/app' },
    { local: '', remote: '/var/www/root' }
  ]
  it('longest remote prefix wins, whole-project mapping is the fallback', () => {
    expect(reverseMapDeployPath(mappings, '/var/www/app/a/b.ts')).toBe('src/a/b.ts')
    expect(reverseMapDeployPath(mappings, '/var/www/app')).toBe('src')
    expect(reverseMapDeployPath(mappings, '/var/www/root/docs/x.md')).toBe('docs/x.md')
    expect(reverseMapDeployPath(mappings, '/var/www/root')).toBe('')
  })
  it('outside mappings → null', () => {
    expect(reverseMapDeployPath([{ local: 'src', remote: '/srv' }], '/etc/x')).toBeNull()
  })
})

describe('deploy target sanitizers', () => {
  it('keeps valid targets, drops invalid ones', () => {
    const list = mergeDeployTargets([
      { id: 'dep-1', name: 'prod', serverId: 'srv-1', mappings: [{ local: 'src', remote: '/var/www' }], deployMode: 'auto', watchMode: 'events', deleteRemote: false },
      { id: 'bad id!', serverId: 'srv-1', mappings: [] },
      { id: 'dep-2', serverId: 'srv-1', mappings: [{ local: 'a/../b', remote: '/srv' }] },
      { id: 'dep-3', serverId: 'srv-1', mappings: [{ local: 'x', remote: 'relative/path' }] }
    ])
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ id: 'dep-1', deployMode: 'auto', watchMode: 'events', deleteRemote: false })
  })

  it('defaults mode/watch/delete', () => {
    const list = mergeDeployTargets([{ id: 'dep-9', serverId: 'srv-1', mappings: [{ local: '', remote: '/srv' }] }])
    expect(list[0]).toMatchObject({ deployMode: 'off', watchMode: 'watcher', deleteRemote: true })
  })

  it('exclusions: keeps valid rel paths, drops invalid and duplicates, absent → []', () => {
    const list = mergeDeployTargets([
      { id: 'dep-1', serverId: 'srv-1', mappings: [{ local: '', remote: '/srv' }], exclusions: ['var/cache', 'var/cache', '.git', '/abs', 'a/../b', 'config/local.yml', 42] }
    ])
    expect(list[0].exclusions).toEqual(['var/cache', '.git', 'abs', 'config/local.yml'])
    const none = mergeDeployTargets([{ id: 'dep-2', serverId: 'srv-1', mappings: [{ local: '', remote: '/srv' }] }])
    expect(none[0].exclusions).toEqual([])
  })

  it('project map drops empty lists', () => {
    const map = mergeProjectDeployTargets({ 'native\u0000C:\\p': [{ id: 'dep-1', serverId: 's', mappings: [{ local: '', remote: '/r' }] }], 'native\u0000C:\\q': [] })
    expect(Object.keys(map)).toEqual(['native\u0000C:\\p'])
  })

  it('db tunnel: serverId allows empty host/user, without serverId host is required', () => {
    const viaServer = mergeDbConnections([{ id: 'db1', host: 'db.internal', port: 5432, database: 'app', user: 'u', authType: 'password', ssh: { host: '', port: 22, user: '', auth: 'password', serverId: 'srv-1' } }])
    expect(viaServer).toHaveLength(1)
    expect(viaServer[0].ssh?.serverId).toBe('srv-1')
    const manual = mergeDbConnections([{ id: 'db2', host: 'h', port: 5432, database: 'app', user: 'u', authType: 'password', ssh: { host: '', port: 22, user: '', auth: 'password' } }])
    expect(manual).toHaveLength(1)
    expect(manual[0].ssh).toBeUndefined()
  })
})

describe('DeployService upload/delete', () => {
  it('onLocalWrite uploads mapped file (save mode)', async () => {
    const projectDir = tempDir('piwright-deploy-')
    writeFileSync(join(projectDir, 'a.txt'), 'v1')
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-1', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      deployMode: 'save', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`native\u0000${projectDir.replace(/\\/g, '/')}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    await deploy.onLocalWrite(project, 'a.txt')
    expect(server.files.get('/var/www/a.txt')?.data.toString('utf8')).toBe('v1')
    writeFileSync(join(projectDir, 'a.txt'), 'v2')
    await deploy.onLocalWrite(project, 'a.txt')
    expect(server.files.get('/var/www/a.txt')?.data.toString('utf8')).toBe('v2')
  })

  it('onLocalWrite skips unmapped paths and off-mode targets', async () => {
    const projectDir = tempDir('piwright-deploy-')
    writeFileSync(join(projectDir, 'a.txt'), 'x')
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-1', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: 'src', remote: '/var/www' }],
      deployMode: 'off', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`native\u0000${projectDir.replace(/\\/g, '/')}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    await deploy.onLocalWrite(project, 'a.txt')
    expect(server.files.size).toBe(0)
  })

  it('isDeployExcluded matches the entry and anything inside it', () => {
    expect(isDeployExcluded(['var', 'config/local.yml'], 'var')).toBe(true)
    expect(isDeployExcluded(['var', 'config/local.yml'], 'var/cache/x.txt')).toBe(true)
    expect(isDeployExcluded(['var', 'config/local.yml'], 'config/local.yml')).toBe(true)
    expect(isDeployExcluded(['var'], 'varx')).toBe(false)
    expect(isDeployExcluded(['var'], 'config/local.yml')).toBe(false)
    expect(isDeployExcluded(undefined, 'var')).toBe(false)
  })

  it('withDefaultDeployExclusions appends missing defaults idempotently', () => {
    expect(withDefaultDeployExclusions(['var', 'custom'])).toEqual(['var', 'custom', '.git', '.idea', '.piwright'])
    expect(withDefaultDeployExclusions(['.git', '.idea', '.piwright', 'var'])).toEqual(['.git', '.idea', '.piwright', 'var'])
  })

  it('onLocalWrite skips excluded paths', async () => {
    const projectDir = tempDir('piwright-deploy-')
    mkdirSync(join(projectDir, 'var'), { recursive: true })
    writeFileSync(join(projectDir, 'var', 'c.txt'), 'x')
    writeFileSync(join(projectDir, 'a.txt'), 'y')
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-1', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      exclusions: ['var'],
      deployMode: 'save', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`native\u0000${projectDir.replace(/\\/g, '/')}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    await deploy.onLocalWrite(project, 'var/c.txt')
    await deploy.onLocalWrite(project, 'a.txt')
    expect(server.files.has('/var/www/var/c.txt')).toBe(false)
    expect(server.files.get('/var/www/a.txt')?.data.toString('utf8')).toBe('y')
  })

  it('onLocalDelete skips excluded paths', async () => {
    const projectDir = tempDir('piwright-deploy-')
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-1', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      exclusions: ['var'],
      deployMode: 'save', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`native\u0000${projectDir.replace(/\\/g, '/')}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    server.files.set('/var/www/var/c.txt', { data: Buffer.from('x'), mtime: 1 })
    server.files.set('/var/www/a.txt', { data: Buffer.from('y'), mtime: 1 })
    await deploy.onLocalDelete(project, 'var/c.txt')
    await deploy.onLocalDelete(project, 'a.txt')
    expect(server.files.has('/var/www/var/c.txt')).toBe(true)
    expect(server.files.has('/var/www/a.txt')).toBe(false)
  })

  it('onTurnEnd uploads modified and deletes removed files', async () => {
    const projectDir = tempDir('piwright-deploy-')
    execFileSync('git', ['-C', projectDir, 'init', '-b', 'main'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'config', 'user.email', 't@t'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'config', 'user.name', 't'], { stdio: 'ignore' })
    writeFileSync(join(projectDir, 'a.txt'), 'base')
    writeFileSync(join(projectDir, 'b.txt'), 'base')
    execFileSync('git', ['-C', projectDir, 'add', '.'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'commit', '-m', 'init'], { stdio: 'ignore' })
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-1', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      deployMode: 'auto', watchMode: 'events', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`native\u0000${projectDir.replace(/\\/g, '/')}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    server.files.set('/var/www/a.txt', { data: Buffer.from('base'), mtime: 1 })
    server.files.set('/var/www/b.txt', { data: Buffer.from('base'), mtime: 1 })
    writeFileSync(join(projectDir, 'a.txt'), 'changed')
    rmSync(join(projectDir, 'b.txt'))
    const result = await deploy.onTurnEnd(project)
    expect(result.ok).toBe(true)
    expect(result.uploaded).toBe(1)
    expect(result.deleted).toBe(1)
    expect(server.files.get('/var/www/a.txt')?.data.toString('utf8')).toBe('changed')
    expect(server.files.has('/var/www/b.txt')).toBe(false)
  })

  it('onCheckout uploads branch-switch changes, hook fires on gitService.checkout', async () => {
    const projectDir = tempDir('piwright-deploy-')
    execFileSync('git', ['-C', projectDir, 'init', '-b', 'main'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'config', 'user.email', 't@t'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'config', 'user.name', 't'], { stdio: 'ignore' })
    writeFileSync(join(projectDir, 'a.txt'), 'main')
    execFileSync('git', ['-C', projectDir, 'add', '.'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'commit', '-m', 'main'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'checkout', '-b', 'feature'], { stdio: 'ignore' })
    writeFileSync(join(projectDir, 'a.txt'), 'feature')
    writeFileSync(join(projectDir, 'new.txt'), 'new')
    execFileSync('git', ['-C', projectDir, 'add', '.'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'commit', '-m', 'feature'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'checkout', 'main'], { stdio: 'ignore' })
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-1', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      deployMode: 'auto', watchMode: 'events', deleteRemote: true
    }
    const { deploy, git: gitService } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`native\u0000${projectDir.replace(/\\/g, '/')}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    let hookProject: string | null = null
    gitService.onCheckoutSuccess = (p) => {
      hookProject = p.dir
      void deploy.onCheckout(p)
    }
    server.files.set('/var/www/a.txt', { data: Buffer.from('feature'), mtime: 1 })
    server.files.set('/var/www/new.txt', { data: Buffer.from('new'), mtime: 1 })
    await gitService.checkout(project, 'feature', false)
    expect(hookProject).toBe(projectDir)
    // Хук запускает синхронизацию fire-and-forget — ждём её завершения.
    await new Promise((r) => setTimeout(r, 500))
    expect(server.files.get('/var/www/a.txt')?.data.toString('utf8')).toBe('feature')
    expect(server.files.get('/var/www/new.txt')?.data.toString('utf8')).toBe('new')
    // Обратно на main: new.txt удалён на сервере, a.txt откатился.
    await gitService.checkout(project, 'main', false)
    await new Promise((r) => setTimeout(r, 500))
    expect(server.files.has('/var/www/new.txt')).toBe(false)
    expect(server.files.get('/var/www/a.txt')?.data.toString('utf8')).toBe('main')
  })

  it('nameStatusDiff parses A/M/D between commits', async () => {
    const projectDir = tempDir('piwright-deploy-')
    execFileSync('git', ['-C', projectDir, 'init', '-b', 'main'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'config', 'user.email', 't@t'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'config', 'user.name', 't'], { stdio: 'ignore' })
    writeFileSync(join(projectDir, 'a.txt'), '1')
    execFileSync('git', ['-C', projectDir, 'add', '.'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'commit', '-m', 'c1'], { stdio: 'ignore' })
    writeFileSync(join(projectDir, 'a.txt'), '2')
    writeFileSync(join(projectDir, 'b.txt'), 'new')
    rmSync(join(projectDir, 'a.txt'))
    execFileSync('git', ['-C', projectDir, 'add', '-A'], { stdio: 'ignore' })
    execFileSync('git', ['-C', projectDir, 'commit', '-m', 'c2'], { stdio: 'ignore' })
    const git = new GitService(() => ({}) as Settings)
    const diff = await git.nameStatusDiff({ kind: 'native', dir: projectDir }, 'HEAD~1', 'HEAD')
    const byPath = new Map(diff.map((d) => [d.path, d.status[0]]))
    expect(byPath.get('a.txt')).toBe('D')
    expect(byPath.get('b.txt')).toBe('A')
  })

  it('watcher mode: syncWatchers starts watcher for auto+watcher targets and uploads changes', async () => {
    const projectDir = tempDir('piwright-deploy-')
    mkdirSync(join(projectDir, 'src'), { recursive: true })
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-1', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: 'src', remote: '/var/www/src' }],
      deployMode: 'auto', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`native\u0000${projectDir.replace(/\\/g, '/')}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    deploy.syncWatchers()
    await new Promise((r) => setTimeout(r, 300))
    writeFileSync(join(projectDir, 'src', 'w.txt'), 'watched')
    // debounce 1500 мс + запись
    await new Promise((r) => setTimeout(r, 3000))
    expect(server.files.get('/var/www/src/w.txt')?.data.toString('utf8')).toBe('watched')
    deploy.dispose()
  }, 15000)

  it('watcher mode: deleting a local directory removes it on the host recursively', async () => {
    const projectDir = tempDir('piwright-deploy-')
    mkdirSync(join(projectDir, 'src', 'sub'), { recursive: true })
    writeFileSync(join(projectDir, 'src', 'sub', 'a.txt'), 'a')
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-dir', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: 'src', remote: '/var/www/src' }],
      deployMode: 'auto', watchMode: 'watcher', deleteRemote: true
    }
    server.files.set('/var/www/src/sub/a.txt', { data: Buffer.from('old'), mtime: 1 })
    server.dirs.add('/var/www/src/sub')
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`native\u0000${projectDir.replace(/\\/g, '/')}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    deploy.syncWatchers()
    await new Promise((r) => setTimeout(r, 300))
    rmSync(join(projectDir, 'src', 'sub'), { recursive: true })
    await new Promise((r) => setTimeout(r, 3500))
    expect(server.files.has('/var/www/src/sub/a.txt')).toBe(false)
    expect(server.dirs.has('/var/www/src/sub')).toBe(false)
    deploy.dispose()
  }, 15000)

  // Воспроизводит баг с канбана: симлинк AGENTS.md -> CLAUDE.md в WSL-проекте ронял main
  // (fs.lstat через \\wsl.localhost на симлинк = EISDIR, chokidar эмитит 'error' без слушателя).
  it('watcher mode: symlink inside WSL UNC project does not crash the watcher', async () => {
    const wslTmp = '\\\\wsl.localhost\\Ubuntu\\tmp'
    if (!existsSync(wslTmp)) return
    const projectDir = mkdtempSync(join(wslTmp, 'piwright-deploy-'))
    dirs.push(projectDir)
    writeFileSync(join(projectDir, 'real.txt'), 'real')
    const linuxDir = `/tmp/${basename(projectDir)}`
    try {
      execFileSync('wsl.exe', ['-d', 'Ubuntu', '--', 'ln', '-s', 'real.txt', `${linuxDir}/agents-link.md`])
    } catch {
      return
    }
    const project: ProjectEntry = { kind: 'wsl', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-wsl', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      deployMode: 'auto', watchMode: 'watcher', deleteRemote: false
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`wsl\u0000${linuxDir}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    deploy.syncWatchers()
    // первый скан поллера — базлайн; симлинк пропускается без lstat (раньше chokidar/readdirp
    // здесь гасил весь скан и ронял процесс)
    await new Promise((r) => setTimeout(r, 2500))
    writeFileSync(join(projectDir, 'after.txt'), 'after')
    await new Promise((r) => setTimeout(r, 4000))
    expect(server.files.get('/var/www/after.txt')?.data.toString('utf8')).toBe('after')
    deploy.dispose()
  }, 30000)

  // Поллер WSL сканирует через find внутри дистрибутива: UNC-обход большого дерева занимает
  // ~45с (детекция изменения — минуты), find — ~0.5с.
  it('WSL poller: scanRootViaWsl scans via find inside the distro (cyrillic, spaces), bad distro → false', async () => {
    const wslTmp = '\\\\wsl.localhost\\Ubuntu\\tmp'
    if (!existsSync(wslTmp)) return
    const projectDir = mkdtempSync(join(wslTmp, 'piwright-deploy-'))
    dirs.push(projectDir)
    mkdirSync(join(projectDir, 'sub dir'), { recursive: true })
    writeFileSync(join(projectDir, 'sub dir', 'файл тест.txt'), 'x')
    const { deploy } = makeDeployService({
      projects: [],
      servers: [makeServerEntry('srv-1')],
      targets: {},
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    const out = new Map<string, number>()
    const ok = await (deploy as unknown as { scanRootViaWsl(root: string, out: Map<string, number>): Promise<boolean> }).scanRootViaWsl(projectDir, out)
    expect(ok).toBe(true)
    const mtime = out.get('sub dir/файл тест.txt')
    expect(typeof mtime).toBe('number')
    expect(mtime).toBeGreaterThan(0)
    const bad = await (deploy as unknown as { scanRootViaWsl(root: string, out: Map<string, number>): Promise<boolean> }).scanRootViaWsl('\\\\wsl.localhost\\No-Such-Distro-XYZ\\tmp', new Map())
    expect(bad).toBe(false)
    deploy.dispose()
  }, 30000)

  it('WSL poller: editor-made change is deployed within seconds, deletion follows', async () => {
    const wslTmp = '\\\\wsl.localhost\\Ubuntu\\tmp'
    if (!existsSync(wslTmp)) return
    const projectDir = mkdtempSync(join(wslTmp, 'piwright-deploy-'))
    dirs.push(projectDir)
    const linuxDir = `/tmp/${basename(projectDir)}`
    const project: ProjectEntry = { kind: 'wsl', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-wsl-fast', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      deployMode: 'auto', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`wsl\u0000${linuxDir}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    deploy.syncWatchers()
    await new Promise((r) => setTimeout(r, 3000))
    const states = (deploy as unknown as { states: Map<string, { poller: { snapshotSource: string | null } | null }> }).states
    let source: string | null = null
    for (const s of states.values()) source = s.poller?.snapshotSource ?? null
    expect(source).toBe('wsl')
    writeFileSync(join(projectDir, 'fast.txt'), 'fast')
    await new Promise((r) => setTimeout(r, 6000))
    expect(server.files.get('/var/www/fast.txt')?.data.toString('utf8')).toBe('fast')
    rmSync(join(projectDir, 'fast.txt'))
    await new Promise((r) => setTimeout(r, 6000))
    expect(server.files.has('/var/www/fast.txt')).toBe(false)
    deploy.dispose()
  }, 30000)
})

describe('DeployService transfer journal', () => {
  it('onLocalWrite journals a successful auto upload entry', async () => {
    const projectDir = tempDir('piwright-deploy-')
    writeFileSync(join(projectDir, 'a.txt'), 'v1')
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-1', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      deployMode: 'save', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`native\u0000${projectDir.replace(/\\/g, '/')}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    const entries: DeployJournalEntry[] = []
    deploy.onJournal = (entry) => entries.push(entry)
    await deploy.onLocalWrite(project, 'a.txt')
    expect(entries).toHaveLength(1)
    expect(entries[0].op).toBe('upload')
    expect(entries[0].ok).toBe(true)
    expect(entries[0].error).toBeNull()
    expect(entries[0].source).toBe('auto')
    expect(entries[0].target).toBe('prod')
    expect(entries[0].project).toBe(basename(projectDir))
    expect(entries[0].remotePath).toBe('/var/www/a.txt')
    expect(entries[0].localPath).toBe(join(projectDir, 'a.txt'))
    expect(entries[0].ts).toBeLessThanOrEqual(Date.now())
  })

  it('failed upload journals an error entry with the message', async () => {
    const projectDir = tempDir('piwright-deploy-')
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-1', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      deployMode: 'save', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`native\u0000${projectDir.replace(/\\/g, '/')}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    const entries: DeployJournalEntry[] = []
    deploy.onJournal = (entry) => entries.push(entry)
    await deploy.onLocalWrite(project, 'missing.txt')
    expect(entries).toHaveLength(1)
    expect(entries[0].ok).toBe(false)
    expect(entries[0].error).toContain('ENOENT')
    expect(entries[0].source).toBe('auto')
    expect(entries[0].remotePath).toBe('/var/www/missing.txt')
  })

  it('uploadHere/downloadHere journal manual entries, onLocalDelete journals delete', async () => {
    const projectDir = tempDir('piwright-deploy-')
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-j', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      deployMode: 'save', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: { [`native\u0000${projectDir.replace(/\\/g, '/')}`]: [target] },
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    const entries: DeployJournalEntry[] = []
    deploy.onJournal = (entry) => entries.push(entry)
    writeFileSync(join(projectDir, 'u.txt'), 'up')
    const up = await deploy.uploadHere(project, target, '/var/www/u.txt')
    expect(up.ok).toBe(true)
    expect(entries).toHaveLength(1)
    expect(entries[0].op).toBe('upload')
    expect(entries[0].source).toBe('manual')
    expect(entries[0].ok).toBe(true)
    server.dirs.add('/var/www')
    server.files.set('/var/www/d.txt', { data: Buffer.from('from server'), mtime: 1 })
    const down = await deploy.downloadHere(project, target, '/var/www/d.txt')
    expect(down.ok).toBe(true)
    expect(entries).toHaveLength(2)
    expect(entries[1].op).toBe('download')
    expect(entries[1].source).toBe('manual')
    expect(entries[1].remotePath).toBe('/var/www/d.txt')
    expect(entries[1].localPath).toBe(join(projectDir, 'd.txt'))
    await deploy.onLocalDelete(project, 'u.txt')
    expect(entries).toHaveLength(3)
    expect(entries[2].op).toBe('delete')
    expect(entries[2].source).toBe('auto')
    expect(entries[2].ok).toBe(true)
    expect(entries[2].remotePath).toBe('/var/www/u.txt')
  })
})

describe('DeployService remote tree (listDir/rename/remove)', () => {
  function makeTreeService(): { deploy: DeployService; target: DeployTargetEntry } {
    const projectDir = tempDir('piwright-deploy-')
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-tree', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      deployMode: 'off', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: {},
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    return { deploy, target }
  }

  it('listDir returns dirs-first sorted entries', async () => {
    const { deploy, target } = makeTreeService()
    server.dirs.add('/var/www')
    server.dirs.add('/var/www/src')
    server.files.set('/var/www/b.txt', { data: Buffer.from('b'), mtime: 1 })
    server.files.set('/var/www/a.txt', { data: Buffer.from('a'), mtime: 1 })
    const result = await deploy.listDir(target, '/var/www')
    expect(result.ok).toBe(true)
    expect(result.entries.map((e) => `${e.name}${e.isDir ? '/' : ''}`)).toEqual(['src/', 'a.txt', 'b.txt'])
  })

  it('listDir outside mappings is rejected', async () => {
    const { deploy, target } = makeTreeService()
    const result = await deploy.listDir(target, '/etc')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('outside deploy mappings')
  })

  it('rename moves a file within mappings', async () => {
    const { deploy, target } = makeTreeService()
    server.files.set('/var/www/a.txt', { data: Buffer.from('a'), mtime: 1 })
    const result = await deploy.rename(target, '/var/www/a.txt', '/var/www/b.txt')
    expect(result.ok).toBe(true)
    expect(server.files.has('/var/www/a.txt')).toBe(false)
    expect(server.files.get('/var/www/b.txt')?.data.toString('utf8')).toBe('a')
  })

  it('rename outside mappings is rejected', async () => {
    const { deploy, target } = makeTreeService()
    const result = await deploy.rename(target, '/var/www/a.txt', '/etc/passwd')
    expect(result.ok).toBe(false)
  })

  it('remove deletes a file', async () => {
    const { deploy, target } = makeTreeService()
    server.files.set('/var/www/a.txt', { data: Buffer.from('a'), mtime: 1 })
    const result = await deploy.remove(target, '/var/www/a.txt')
    expect(result.ok).toBe(true)
    expect(server.files.has('/var/www/a.txt')).toBe(false)
  })

  it('remove outside mappings is rejected', async () => {
    const { deploy, target } = makeTreeService()
    const result = await deploy.remove(target, '/etc')
    expect(result.ok).toBe(false)
  })
})

describe('DeployService remote file (readFile/writeFile)', () => {
  function makeFileService(): { deploy: DeployService; target: DeployTargetEntry } {
    const projectDir = tempDir('piwright-deploy-')
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-file', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      deployMode: 'off', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: {},
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    return { deploy, target }
  }

  it('readFile returns file content', async () => {
    const { deploy, target } = makeFileService()
    server.files.set('/var/www/a.txt', { data: Buffer.from('hello'), mtime: 1 })
    const result = await deploy.readFile(target, '/var/www/a.txt')
    expect(result.ok).toBe(true)
    expect(result.content).toBe('hello')
  })

  it('readFile outside mappings is rejected', async () => {
    const { deploy, target } = makeFileService()
    const result = await deploy.readFile(target, '/etc/passwd')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('outside deploy mappings')
  })

  it('readFile rejects a directory', async () => {
    const { deploy, target } = makeFileService()
    server.dirs.add('/var/www/src')
    const result = await deploy.readFile(target, '/var/www/src')
    expect(result.ok).toBe(false)
    expect(result.error).toBe('Not a regular file')
  })

  it('readFile rejects a binary file', async () => {
    const { deploy, target } = makeFileService()
    server.files.set('/var/www/a.bin', { data: Buffer.from([0x00, 0x01, 0x02]), mtime: 1 })
    const result = await deploy.readFile(target, '/var/www/a.bin')
    expect(result.ok).toBe(false)
    expect(result.error).toBe('Binary file cannot be edited')
  })

  it('readFile rejects an oversized file', async () => {
    const { deploy, target } = makeFileService()
    server.files.set('/var/www/big.txt', { data: Buffer.alloc(2 * 1024 * 1024 + 1, 0x61), mtime: 1 })
    const result = await deploy.readFile(target, '/var/www/big.txt')
    expect(result.ok).toBe(false)
    expect(result.error).toBe('File is too large to edit')
  })

  it('writeFile writes content to the host', async () => {
    const { deploy, target } = makeFileService()
    const result = await deploy.writeFile(target, '/var/www/a.txt', 'new content')
    expect(result.ok).toBe(true)
    expect(server.files.get('/var/www/a.txt')?.data.toString('utf8')).toBe('new content')
  })

  it('writeFile outside mappings is rejected', async () => {
    const { deploy, target } = makeFileService()
    const result = await deploy.writeFile(target, '/etc/passwd', 'x')
    expect(result.ok).toBe(false)
    expect(server.files.has('/etc/passwd')).toBe(false)
  })
})

describe('DeployService upload/download/permissions/copy', () => {
  function makeOpsService(): { deploy: DeployService; target: DeployTargetEntry; project: ProjectEntry; projectDir: string } {
    const projectDir = tempDir('piwright-deploy-')
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-ops', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      deployMode: 'off', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: {},
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    return { deploy, target, project, projectDir }
  }

  it('uploadHere uploads a local file over the remote one', async () => {
    const { deploy, target, project, projectDir } = makeOpsService()
    writeFileSync(join(projectDir, 'a.txt'), 'local version')
    server.files.set('/var/www/a.txt', { data: Buffer.from('old'), mtime: 1 })
    const result = await deploy.uploadHere(project, target, '/var/www/a.txt')
    expect(result.ok).toBe(true)
    expect(result.uploaded).toBe(1)
    expect(server.files.get('/var/www/a.txt')?.data.toString('utf8')).toBe('local version')
  })

  it('uploadHere uploads a local directory recursively', async () => {
    const { deploy, target, project, projectDir } = makeOpsService()
    mkdirSync(join(projectDir, 'sub', 'inner'), { recursive: true })
    writeFileSync(join(projectDir, 'sub', 'x.txt'), 'x')
    writeFileSync(join(projectDir, 'sub', 'inner', 'y.txt'), 'y')
    server.dirs.add('/var/www')
    const result = await deploy.uploadHere(project, target, '/var/www/sub')
    expect(result.ok).toBe(true)
    expect(result.uploaded).toBe(2)
    expect(server.files.get('/var/www/sub/x.txt')?.data.toString('utf8')).toBe('x')
    expect(server.files.get('/var/www/sub/inner/y.txt')?.data.toString('utf8')).toBe('y')
  })

  it('uploadHere skips excluded children in directory upload', async () => {
    const { deploy, target, project, projectDir } = makeOpsService()
    target.exclusions = ['sub/skip']
    mkdirSync(join(projectDir, 'sub', 'skip'), { recursive: true })
    writeFileSync(join(projectDir, 'sub', 'a.txt'), 'a')
    writeFileSync(join(projectDir, 'sub', 'skip', 'b.txt'), 'b')
    server.dirs.add('/var/www')
    const result = await deploy.uploadHere(project, target, '/var/www/sub')
    expect(result.ok).toBe(true)
    expect(result.uploaded).toBe(1)
    expect(server.files.has('/var/www/sub/skip/b.txt')).toBe(false)
  })

  it('uploadHere of excluded path is rejected', async () => {
    const { deploy, target, project, projectDir } = makeOpsService()
    target.exclusions = ['sub']
    mkdirSync(join(projectDir, 'sub'), { recursive: true })
    writeFileSync(join(projectDir, 'sub', 'a.txt'), 'a')
    server.dirs.add('/var/www')
    const result = await deploy.uploadHere(project, target, '/var/www/sub')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('excluded')
  })

  it('uploadHere fails when the local counterpart is missing', async () => {
    const { deploy, target, project } = makeOpsService()
    server.dirs.add('/var/www')
    const result = await deploy.uploadHere(project, target, '/var/www/missing.txt')
    expect(result.ok).toBe(false)
  })

  it('uploadHere outside mappings is rejected', async () => {
    const { deploy, target, project } = makeOpsService()
    const result = await deploy.uploadHere(project, target, '/etc/x')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('outside deploy mappings')
  })

  it('downloadHere saves a remote file into the project', async () => {
    const { deploy, target, project, projectDir } = makeOpsService()
    server.dirs.add('/var/www')
    server.files.set('/var/www/d.txt', { data: Buffer.from('from server'), mtime: 1 })
    const result = await deploy.downloadHere(project, target, '/var/www/d.txt')
    expect(result.ok).toBe(true)
    expect(result.uploaded).toBe(1)
    expect(readFileSync(join(projectDir, 'd.txt'), 'utf8')).toBe('from server')
  })

  it('downloadHere saves a remote directory recursively', async () => {
    const { deploy, target, project, projectDir } = makeOpsService()
    server.dirs.add('/var/www')
    server.dirs.add('/var/www/tree')
    server.dirs.add('/var/www/tree/nested')
    server.files.set('/var/www/tree/f1.txt', { data: Buffer.from('f1'), mtime: 1 })
    server.files.set('/var/www/tree/nested/f2.txt', { data: Buffer.from('f2'), mtime: 1 })
    const result = await deploy.downloadHere(project, target, '/var/www/tree')
    expect(result.ok).toBe(true)
    expect(result.uploaded).toBe(2)
    expect(readFileSync(join(projectDir, 'tree', 'f1.txt'), 'utf8')).toBe('f1')
    expect(readFileSync(join(projectDir, 'tree', 'nested', 'f2.txt'), 'utf8')).toBe('f2')
  })

  it('downloadHere outside mappings is rejected', async () => {
    const { deploy, target, project } = makeOpsService()
    const result = await deploy.downloadHere(project, target, '/etc/passwd')
    expect(result.ok).toBe(false)
  })

  it('statEntry returns mode and chmod applies it', async () => {
    const { deploy, target } = makeOpsService()
    server.dirs.add('/var/www')
    server.files.set('/var/www/a.txt', { data: Buffer.from('a'), mtime: 1 })
    const before = await deploy.statEntry(target, '/var/www/a.txt')
    expect(before.ok).toBe(true)
    expect(before.isDir).toBe(false)
    expect(before.mode & 0o777).toBe(0o644)
    const changed = await deploy.chmod(target, '/var/www/a.txt', 0o600)
    expect(changed.ok).toBe(true)
    const after = await deploy.statEntry(target, '/var/www/a.txt')
    expect(after.mode & 0o777).toBe(0o600)
  })

  it('chmod outside mappings is rejected', async () => {
    const { deploy, target } = makeOpsService()
    const result = await deploy.chmod(target, '/etc/passwd', 0o644)
    expect(result.ok).toBe(false)
  })

  it('copyPath copies a file on the server', async () => {
    const { deploy, target } = makeOpsService()
    server.dirs.add('/var/www')
    server.files.set('/var/www/a.txt', { data: Buffer.from('body'), mtime: 1 })
    const result = await deploy.copyPath(target, '/var/www/a.txt', '/var/www/b.txt')
    expect(result.ok).toBe(true)
    expect(server.files.get('/var/www/b.txt')?.data.toString('utf8')).toBe('body')
    expect(server.files.has('/var/www/a.txt')).toBe(true)
  })

  it('copyPath copies a directory recursively', async () => {
    const { deploy, target } = makeOpsService()
    server.dirs.add('/var/www')
    server.dirs.add('/var/www/src')
    server.dirs.add('/var/www/src/deep')
    server.files.set('/var/www/src/f1.txt', { data: Buffer.from('f1'), mtime: 1 })
    server.files.set('/var/www/src/deep/f2.txt', { data: Buffer.from('f2'), mtime: 1 })
    const result = await deploy.copyPath(target, '/var/www/src', '/var/www/dst')
    expect(result.ok).toBe(true)
    expect(server.files.get('/var/www/dst/f1.txt')?.data.toString('utf8')).toBe('f1')
    expect(server.files.get('/var/www/dst/deep/f2.txt')?.data.toString('utf8')).toBe('f2')
  })

  it('copyPath outside mappings is rejected', async () => {
    const { deploy, target } = makeOpsService()
    const result = await deploy.copyPath(target, '/var/www/a.txt', '/etc/x')
    expect(result.ok).toBe(false)
  })

  it('copyPath fails when the source does not exist', async () => {
    const { deploy, target } = makeOpsService()
    server.dirs.add('/var/www')
    const result = await deploy.copyPath(target, '/var/www/nope', '/var/www/x')
    expect(result.ok).toBe(false)
  })
})

describe('DeployService compare/syncApply', () => {
  function makeSyncService(): { deploy: DeployService; target: DeployTargetEntry; project: ProjectEntry; projectDir: string } {
    const projectDir = tempDir('piwright-deploy-')
    const project: ProjectEntry = { kind: 'native', dir: projectDir }
    const target: DeployTargetEntry = {
      id: 'dep-sync', name: 'prod', serverId: 'srv-1',
      mappings: [{ local: '', remote: '/var/www' }],
      deployMode: 'off', watchMode: 'watcher', deleteRemote: true
    }
    const { deploy } = makeDeployService({
      projects: [project],
      servers: [makeServerEntry('srv-1')],
      targets: {},
      secretsDir: tempDir('piwright-deploy-sec-')
    })
    return { deploy, target, project, projectDir }
  }

  /** true — ссылка создана (junction на Windows без привилегий, symlink на остальных). */
  function makeDirLink(target: string, link: string): boolean {
    try {
      if (process.platform === 'win32') execFileSync('cmd.exe', ['/d', '/s', '/c', 'mklink', '/J', link, target])
      else symlinkSync(target, link, 'dir')
      return true
    } catch {
      return false
    }
  }

  function makeFileLink(target: string, link: string): boolean {
    try {
      symlinkSync(target, link, 'file')
      return true
    } catch {
      return false
    }
  }

  it('compare returns only differing rows with project-relative paths', async () => {
    const { deploy, target, project, projectDir } = makeSyncService()
    mkdirSync(join(projectDir, 'sub'))
    writeFileSync(join(projectDir, 'same.txt'), 'equal')
    writeFileSync(join(projectDir, 'diff-size.txt'), 'local long text')
    writeFileSync(join(projectDir, 'local-only.txt'), 'mine')
    writeFileSync(join(projectDir, 'sub', 'nested.txt'), 'n1')
    server.dirs.add('/var/www')
    server.files.set('/var/www/same.txt', { data: Buffer.from('equal'), mtime: 1 })
    server.files.set('/var/www/diff-size.txt', { data: Buffer.from('short'), mtime: 1 })
    server.files.set('/var/www/remote-only.txt', { data: Buffer.from('theirs'), mtime: 1 })
    server.files.set('/var/www/ghost-dir-marker', { data: Buffer.from('x'), mtime: 1 })

    const result = await deploy.compare(project, target, '')
    expect(result.ok).toBe(true)
    expect(result.remoteRoot).toBe('/var/www')
    const paths = result.rows.map((r) => r.path).sort()
    expect(paths).toEqual(['diff-size.txt', 'ghost-dir-marker', 'local-only.txt', 'remote-only.txt', 'sub/nested.txt'])
    const differ = result.rows.find((r) => r.path === 'diff-size.txt')
    expect(differ).toMatchObject({ status: 'differ', localSize: 'local long text'.length, remoteSize: 5 })
    const localOnly = result.rows.find((r) => r.path === 'local-only.txt')
    expect(localOnly).toMatchObject({ status: 'local-only', remoteSize: null })
    const remoteOnly = result.rows.find((r) => r.path === 'remote-only.txt')
    expect(remoteOnly).toMatchObject({ status: 'remote-only', localSize: null })
  })

  it('compare skips excluded paths on both sides', async () => {
    const { deploy, target, project, projectDir } = makeSyncService()
    target.exclusions = ['skip-dir', 'gone.txt']
    mkdirSync(join(projectDir, 'skip-dir'))
    writeFileSync(join(projectDir, 'skip-dir', 'x.txt'), 'x')
    writeFileSync(join(projectDir, 'gone.txt'), 'g')
    writeFileSync(join(projectDir, 'keep.txt'), 'k')
    server.dirs.add('/var/www')
    server.files.set('/var/www/gone.txt', { data: Buffer.from('remote'), mtime: 1 })
    const result = await deploy.compare(project, target, '')
    expect(result.ok).toBe(true)
    expect(result.rows.map((r) => r.path)).toEqual(['keep.txt'])
  })

  it('compare lists files only: no folder rows, one-sided folders expand to their files, empty folders vanish', async () => {
    const { deploy, target, project, projectDir } = makeSyncService()
    mkdirSync(join(projectDir, 'local-dir', 'deep'), { recursive: true })
    mkdirSync(join(projectDir, 'empty-local-dir'))
    writeFileSync(join(projectDir, 'local-dir', 'a.txt'), 'a')
    writeFileSync(join(projectDir, 'local-dir', 'deep', 'b.txt'), 'b')
    server.dirs.add('/var/www')
    server.dirs.add('/var/www/remote-dir')
    server.dirs.add('/var/www/empty-remote-dir')
    server.files.set('/var/www/remote-dir/c.txt', { data: Buffer.from('c'), mtime: 1 })

    const result = await deploy.compare(project, target, '')
    expect(result.ok).toBe(true)
    const paths = result.rows.map((r) => r.path).sort()
    expect(paths).toEqual(['local-dir/a.txt', 'local-dir/deep/b.txt', 'remote-dir/c.txt'])
    expect(result.rows.find((r) => r.path === 'local-dir/a.txt')).toMatchObject({ status: 'local-only' })
    expect(result.rows.find((r) => r.path === 'remote-dir/c.txt')).toMatchObject({ status: 'remote-only' })
  })

  it('compare resolves local symlinks: dir link traversed, file link compared by content, broken skipped', async () => {
    const { deploy, target, project, projectDir } = makeSyncService()
    mkdirSync(join(projectDir, 'real'))
    writeFileSync(join(projectDir, 'real', 'inner.txt'), 'inner')
    writeFileSync(join(projectDir, 'target-file.txt'), 'link content')
    const dirLinked = makeDirLink(join(projectDir, 'real'), join(projectDir, 'link-dir'))
    const fileLinked = makeFileLink(join(projectDir, 'target-file.txt'), join(projectDir, 'link-file'))
    makeFileLink(join(projectDir, 'missing-target'), join(projectDir, 'broken'))
    server.dirs.add('/var/www')

    const result = await deploy.compare(project, target, '')
    expect(result.ok).toBe(true)
    const paths = result.rows.map((r) => r.path).sort()
    const expected = ['real/inner.txt', 'target-file.txt']
    if (dirLinked) expected.push('link-dir/inner.txt')
    if (fileLinked) expected.push('link-file')
    expect(paths).toEqual(expected.sort())
    expect(paths.includes('broken')).toBe(false)
    expect(paths.includes('link-dir')).toBe(false)
    if (fileLinked) {
      expect(result.rows.find((r) => r.path === 'link-file')).toMatchObject({ status: 'local-only', localSize: 'link content'.length })
    }
  })

  it('compare resolves remote symlinks: dir link traversed, file link compared, broken skipped, loop guarded', async () => {
    const { deploy, target, project, projectDir } = makeSyncService()
    mkdirSync(join(projectDir, 'real-dir'))
    writeFileSync(join(projectDir, 'real-dir', 'remote-inner.txt'), 'remote inner')
    writeFileSync(join(projectDir, 'same-name.txt'), 'local')
    server.dirs.add('/var/www')
    server.dirs.add('/var/www/real-dir')
    server.files.set('/var/www/real-dir/remote-inner.txt', { data: Buffer.from('remote inner'), mtime: 1 })
    server.files.set('/var/www/real-file.txt', { data: Buffer.from('remote file content'), mtime: 1 })
    server.symlinks.set('/var/www/link-dir', '/var/www/real-dir')
    server.symlinks.set('/var/www/link-file', '/var/www/real-file.txt')
    server.symlinks.set('/var/www/broken', '/var/www/nothing-here')
    server.symlinks.set('/var/www/loop', '/var/www')

    const result = await deploy.compare(project, target, '')
    expect(result.ok).toBe(true)
    const paths = result.rows.map((r) => r.path).sort()
    expect(paths).toEqual(['link-dir/remote-inner.txt', 'link-file', 'real-file.txt', 'same-name.txt'])
    expect(result.rows.find((r) => r.path === 'link-file')).toMatchObject({ status: 'remote-only', remoteSize: 'remote file content'.length })
    expect(result.rows.find((r) => r.path === 'link-dir/remote-inner.txt')).toMatchObject({ status: 'remote-only' })
  })

  it('compare treats equal size with different content as differ (md5)', async () => {
    const { deploy, target, project, projectDir } = makeSyncService()
    writeFileSync(join(projectDir, 'a.bin'), 'aaaa')
    server.dirs.add('/var/www')
    server.files.set('/var/www/a.bin', { data: Buffer.from('bbbb'), mtime: 1 })
    const result = await deploy.compare(project, target, '')
    expect(result.rows.map((r) => r.path)).toEqual(['a.bin'])
    expect(result.rows[0].status).toBe('differ')
  })

  it('compare of a single file returns one row with the file path', async () => {
    const { deploy, target, project, projectDir } = makeSyncService()
    writeFileSync(join(projectDir, 'f.txt'), 'local')
    server.dirs.add('/var/www')
    server.files.set('/var/www/f.txt', { data: Buffer.from('remote!'), mtime: 1 })
    const result = await deploy.compare(project, target, 'f.txt')
    expect(result.ok).toBe(true)
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({ path: 'f.txt', status: 'differ' })
  })

  it('compare rejects paths outside mappings and missing remote roots', async () => {
    const { deploy, target, project, projectDir } = makeSyncService()
    const unmapped: DeployTargetEntry = { ...target, mappings: [{ local: 'src', remote: '/srv' }] }
    writeFileSync(join(projectDir, 'x.txt'), 'x')
    const outside = await deploy.compare(project, unmapped, 'x.txt')
    expect(outside.ok).toBe(false)
    expect(outside.error).toBe('Path is outside deploy mappings')
    const noRemote = await deploy.compare(project, target, 'x.txt')
    expect(noRemote.ok).toBe(false)
  })

  it('syncApply uploads, downloads and deletes per item', async () => {
    const { deploy, target, project, projectDir } = makeSyncService()
    mkdirSync(join(projectDir, 'sub'))
    writeFileSync(join(projectDir, 'up.txt'), 'to server')
    writeFileSync(join(projectDir, 'gone.txt'), 'delete me')
    server.dirs.add('/var/www')
    server.dirs.add('/var/www/sub')
    server.files.set('/var/www/down.txt', { data: Buffer.from('from server'), mtime: 1 })
    server.files.set('/var/www/gone.txt', { data: Buffer.from('old'), mtime: 1 })
    server.dirs.add('/var/www/empty-dir')

    const result = await deploy.syncApply(project, target, '', [
      { path: 'up.txt', op: 'upload' },
      { path: 'down.txt', op: 'download' },
      { path: 'gone.txt', op: 'delete-remote' },
      { path: 'empty-dir', op: 'delete-remote' }
    ])
    expect(result.ok).toBe(true)
    expect(result.uploaded).toBe(1)
    expect(result.downloaded).toBe(1)
    expect(result.deletedRemote).toBe(2)
    expect(server.files.get('/var/www/up.txt')?.data.toString('utf8')).toBe('to server')
    expect(readFileSync(join(projectDir, 'down.txt'), 'utf8')).toBe('from server')
    expect(server.files.has('/var/www/gone.txt')).toBe(false)
    expect(server.dirs.has('/var/www/empty-dir')).toBe(false)
  })

  it('syncApply uploads a local directory recursively', async () => {
    const { deploy, target, project, projectDir } = makeSyncService()
    mkdirSync(join(projectDir, 'pkg', 'deep'), { recursive: true })
    writeFileSync(join(projectDir, 'pkg', 'a.txt'), 'a')
    writeFileSync(join(projectDir, 'pkg', 'deep', 'b.txt'), 'b')
    server.dirs.add('/var/www')
    const result = await deploy.syncApply(project, target, '', [{ path: 'pkg', op: 'upload' }])
    expect(result.ok).toBe(true)
    expect(result.uploaded).toBe(1)
    expect(server.files.get('/var/www/pkg/a.txt')?.data.toString('utf8')).toBe('a')
    expect(server.files.get('/var/www/pkg/deep/b.txt')?.data.toString('utf8')).toBe('b')
  })

  it('syncApply rejects paths outside the compared root', async () => {
    const { deploy, target, project, projectDir } = makeSyncService()
    mkdirSync(join(projectDir, 'inside'))
    writeFileSync(join(projectDir, 'secret.txt'), 'top secret')
    server.dirs.add('/var/www')
    const result = await deploy.syncApply(project, target, 'inside', [{ path: 'secret.txt', op: 'upload' }])
    expect(result.ok).toBe(false)
    expect(result.failures).toHaveLength(1)
    expect(server.files.has('/var/www/secret.txt')).toBe(false)
  })
})