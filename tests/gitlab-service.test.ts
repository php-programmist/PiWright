import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectEntry, Settings } from '../src/shared/ipc-contracts'
import { GLAB_NO_SSH, GLAB_NO_WSL } from '../src/shared/glab-probe'
import { DEFAULT_SETTINGS } from '../src/main/settings/settings'
import { buildBashCommand, buildWslSpawnArgs } from '../src/main/pi/backends/shell'

const { spawnMock, sshExec, sshFastGet } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  sshExec: vi.fn(),
  sshFastGet: vi.fn()
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  spawn: spawnMock
}))

vi.mock('../src/main/ssh/ssh-service', () => ({
  getSshService: () => ({ exec: sshExec, sftp: async () => ({ fastGet: sshFastGet }) })
}))

vi.mock('../src/main/pi/backends/wsl', () => ({
  listWslDistros: vi.fn(async () => ['Ubuntu']),
  wslPathFor: vi.fn(async () => '/wsl/cwd')
}))

import { GitLabService } from '../src/main/gitlab/gitlab-service'
import { listWslDistros, wslPathFor } from '../src/main/pi/backends/wsl'

const native: ProjectEntry = { kind: 'native', dir: 'D:\\proj' }
const wsl: ProjectEntry = { kind: 'wsl', dir: '\\\\wsl.localhost\\Ubuntu\\home\\a\\proj' }
const ssh: ProjectEntry = { kind: 'ssh', dir: '/home/a/proj', serverId: 's1' }
const server = { id: 's1', name: 'box', host: 'example', port: 22, user: 'a', auth: 'agent' as const }

function settingsOf(patch: Partial<Settings> = {}): Settings {
  return { ...DEFAULT_SETTINGS, wslDistro: 'Ubuntu', sshServers: [server], ...patch }
}

function scriptedChild(output: { stdout?: string; stderr?: string; code?: number; error?: Error }): {
  kill: ReturnType<typeof vi.fn>
} {
  const stdoutHandlers: Array<(chunk: string) => void> = []
  const stderrHandlers: Array<(chunk: string) => void> = []
  const handlers: Record<string, (value?: unknown) => void> = {}
  let started = false
  const emit = (): void => {
    if (started) return
    started = true
    queueMicrotask(() => {
      if (output.stdout !== undefined) for (const cb of stdoutHandlers) cb(output.stdout)
      if (output.stderr !== undefined) for (const cb of stderrHandlers) cb(output.stderr)
      if (output.error !== undefined) handlers.error?.(output.error)
      else handlers.close?.(output.code ?? 0)
    })
  }
  const child = {
    stdout: {
      setEncoding: vi.fn(),
      on: (event: string, cb: (chunk: string) => void) => {
        if (event === 'data') stdoutHandlers.push(cb)
        return child.stdout
      }
    },
    stderr: {
      setEncoding: vi.fn(),
      on: (event: string, cb: (chunk: string) => void) => {
        if (event === 'data') stderrHandlers.push(cb)
        return child.stderr
      }
    },
    kill: vi.fn(),
    on(event: string, cb: (value?: unknown) => void) {
      handlers[event] = cb
      if (event === 'error' || event === 'close') emit()
      return child
    }
  }
  return child
}

function hangChild(): { stdout: unknown; stderr: unknown; kill: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> } {
  const stream = (): { setEncoding: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> } => ({
    setEncoding: vi.fn(),
    on: vi.fn()
  })
  return { stdout: stream(), stderr: stream(), kill: vi.fn(), on: vi.fn() }
}

describe('GitLabService', () => {
  let service: GitLabService

  beforeEach(() => {
    spawnMock.mockReset()
    sshExec.mockReset()
    sshFastGet.mockReset()
    vi.mocked(listWslDistros).mockReset()
    vi.mocked(listWslDistros).mockResolvedValue(['Ubuntu'])
    vi.mocked(wslPathFor).mockReset()
    vi.mocked(wslPathFor).mockResolvedValue('/wsl/cwd')
    service = new GitLabService(() => settingsOf())
  })

  it('spawns glab on the native backend in the selected repo and inherits env', async () => {
    const previous = process.env.GITLAB_TOKEN
    process.env.GITLAB_TOKEN = 'glpat-secret'
    spawnMock.mockReturnValue(scriptedChild({ stdout: 'ok\n', code: 0 }))
    try {
      const result = await service.run(native, 'web', ['mr', 'list'])
      expect(result).toEqual({ code: 0, stdout: 'ok\n', stderr: '' })
      expect(spawnMock).toHaveBeenCalledTimes(1)
      const [command, args, opts] = spawnMock.mock.calls[0] as [string, string[], { cwd: string; env?: NodeJS.ProcessEnv; stdio: string[] }]
      expect(command).toBe('glab')
      expect(args).toEqual(['mr', 'list'])
      expect(opts.cwd).toBe('D:\\proj\\web')
      expect(opts.env).toBeUndefined()
      expect(opts.stdio[0]).toBe('ignore')
      expect(JSON.stringify(spawnMock.mock.calls)).not.toContain('glpat-secret')
      expect(JSON.stringify(spawnMock.mock.calls)).not.toContain('gitlab.com')
    } finally {
      if (previous === undefined) delete process.env.GITLAB_TOKEN
      else process.env.GITLAB_TOKEN = previous
    }
  })

  it('uses the project root when no repo is selected', async () => {
    spawnMock.mockReturnValue(scriptedChild({}))
    await service.run(native, undefined, ['mr', 'list'])
    const opts = spawnMock.mock.calls[0]?.[2] as { cwd: string }
    expect(opts.cwd).toBe('D:\\proj')
  })

  it('rejects a repo path that is not a single segment', async () => {
    const result = await service.run(native, '../secret', ['mr', 'list'])
    expect(result.code).toBe(-1)
    expect(result.stderr).toBe('Invalid repository.')
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('spawns glab inside the WSL distro', async () => {
    spawnMock.mockReturnValue(scriptedChild({ stdout: '[]', code: 0 }))
    await service.run(wsl, 'web', ['mr', 'list'])
    expect(wslPathFor).toHaveBeenCalledWith('Ubuntu', '\\\\wsl.localhost\\Ubuntu\\home\\a\\proj\\web')
    expect(spawnMock).toHaveBeenCalledWith(
      'wsl.exe',
      buildWslSpawnArgs('Ubuntu', '/wsl/cwd', buildBashCommand('glab', ['mr', 'list'])),
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    )
  })

  it('reports a missing WSL distro instead of spawning', async () => {
    vi.mocked(listWslDistros).mockResolvedValue([])
    service = new GitLabService(() => settingsOf({ wslDistro: ' ' }))
    const result = await service.run(wsl, undefined, ['mr', 'list'])
    expect(result).toEqual({ code: -1, stdout: '', stderr: GLAB_NO_WSL })
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('runs glab over ssh in the posix repo without injecting env', async () => {
    sshExec.mockResolvedValue({ code: 0, stdout: '[]', stderr: '', timedOut: false })
    const result = await service.run(ssh, 'web', ['mr', 'list'])
    expect(result.code).toBe(0)
    expect(sshExec).toHaveBeenCalledWith(server, buildBashCommand('glab', ['mr', 'list']), {
      cwd: '/home/a/proj/web',
      login: true,
      timeoutMs: 30_000
    })
    expect(spawnMock).not.toHaveBeenCalled()
    expect(JSON.stringify(sshExec.mock.calls)).not.toContain('GITLAB_TOKEN')
  })

  it('reports a missing ssh server', async () => {
    const result = await service.run({ ...ssh, serverId: 'gone' }, undefined, ['mr', 'list'])
    expect(result).toEqual({ code: -1, stdout: '', stderr: GLAB_NO_SSH })
    expect(sshExec).not.toHaveBeenCalled()
  })

  it('turns an ssh timeout into a nonzero result and keeps partial stdout', async () => {
    sshExec.mockResolvedValue({ code: null, stdout: 'partial', stderr: '', timedOut: true })
    const result = await service.run(ssh, undefined, ['ci', 'trace', '9'], 30_000)
    expect(result.code).toBe(-1)
    expect(result.stdout).toBe('partial')
    expect(result.stderr).toContain('timed out after 30s')
  })

  it('parses a JSON fixture and requests -F json', async () => {
    const fixture = { pipelines: [{ id: 7, status: 'success' }] }
    spawnMock.mockReturnValue(scriptedChild({ stdout: JSON.stringify(fixture), code: 0 }))
    const result = await service.runJson<typeof fixture>(native, undefined, ['ci', 'list'])
    expect(result.ok).toBe(true)
    expect(result.data).toEqual(fixture)
    expect(result.error).toBeNull()
    const args = spawnMock.mock.calls[0]?.[1] as string[]
    expect(args).toEqual(['ci', 'list', '-F', 'json'])
  })

  it('does not duplicate an existing json format flag', async () => {
    spawnMock.mockReturnValue(scriptedChild({ stdout: '{}', code: 0 }))
    await service.runJson(native, undefined, ['api', 'projects/1', '-F', 'json'])
    expect(spawnMock.mock.calls[0]?.[1]).toEqual(['api', 'projects/1', '-F', 'json'])
  })

  it('uses glab api when the build rejects -F as a format flag', async () => {
    spawnMock
      .mockReturnValueOnce(
        scriptedChild({ code: 1, stderr: "unknown shorthand flag: 'F' in -F\nUsage: glab mr list [flags]\n" })
      )
      .mockReturnValueOnce(scriptedChild({ code: 0, stdout: '[]' }))
    const result = await service.runJson<unknown[]>(native, undefined, ['mr', 'list'])
    expect(result.ok).toBe(true)
    expect(result.data).toEqual([])
    expect(result.error).toBeNull()
    expect(spawnMock.mock.calls[0]?.[1]).toEqual(['mr', 'list', '-F', 'json'])
    expect(spawnMock.mock.calls[1]?.[1]).toEqual([
      'api',
      'projects/:fullpath/merge_requests?state=opened&per_page=30'
    ])
  })

  it('loads a pipeline and its jobs through glab api when -F is rejected', async () => {
    spawnMock
      .mockReturnValueOnce(scriptedChild({ code: 1, stderr: "flag provided but not defined: -F" }))
      .mockReturnValueOnce(scriptedChild({ code: 0, stdout: JSON.stringify({ id: 9, status: 'success', ref: 'main', sha: 'abcdef1234567890', web_url: 'https://gitlab.example/group/app/-/pipelines/9' }) }))
      .mockReturnValueOnce(scriptedChild({ code: 0, stdout: JSON.stringify([{ id: 3, name: 'test', stage: 'test', status: 'success' }]) }))
    const result = await service.runJson<{ jobs: { id: number }[] }>(native, undefined, [
      'ci',
      'get',
      '-p',
      '9',
      '--with-job-details'
    ])
    expect(result.ok).toBe(true)
    expect(result.data?.jobs).toEqual([{ id: 3, name: 'test', stage: 'test', status: 'success' }])
    expect(spawnMock.mock.calls[1]?.[1]).toEqual(['api', 'projects/:fullpath/pipelines/9'])
    expect(spawnMock.mock.calls[2]?.[1]).toEqual(['api', 'projects/:fullpath/pipelines/9/jobs?per_page=100'])
  })

  it('treats a nonzero exit as an error even when stdout is an empty list', async () => {
    spawnMock.mockReturnValue(scriptedChild({ stdout: '[]', stderr: '401 Unauthorized\n', code: 1 }))
    const result = await service.runJson<unknown[]>(native, undefined, ['mr', 'list'])
    expect(result.ok).toBe(false)
    expect(result.data).toBeNull()
    expect(result.code).toBe(1)
    expect(result.error).toBe('401 Unauthorized')
  })

  it('returns stderr when JSON is invalid and does not treat the raw stdout as success', async () => {
    spawnMock.mockReturnValue(scriptedChild({ stdout: 'not-json', stderr: 'bad output\n', code: 0 }))
    const result = await service.runJson(native, undefined, ['ci', 'list'])
    expect(result.ok).toBe(false)
    expect(result.data).toBeNull()
    expect(result.error).toBe('bad output')
    expect(result.error).not.toContain('not-json')
  })

  it('does not surface raw stdout when invalid JSON has no stderr', async () => {
    spawnMock.mockReturnValue(scriptedChild({ stdout: 'not-json', code: 0 }))
    const result = await service.runJson(native, undefined, ['ci', 'list'])
    expect(result.ok).toBe(false)
    expect(result.data).toBeNull()
    expect(result.error).toBe('glab returned invalid JSON')
  })

  it('does not spawn --live, --wait, auth login, or mr merge without --yes', async () => {
    expect((await service.run(native, undefined, ['ci', 'status', '--live'])).stderr).toContain('--live')
    expect((await service.run(native, undefined, ['ci', 'status', '--wait'])).stderr).toContain('--wait')
    expect((await service.run(native, undefined, ['auth', 'login'])).stderr).toContain('TTY')
    expect((await service.run(native, undefined, ['mr', 'merge', '1'])).stderr).toContain('--yes')
    expect((await service.run(native, undefined, ['mr', 'checkout', '4', '--worktree', '../review'])).stderr).toContain('--worktree')
    expect((await service.run(native, undefined, ['ci', 'status', '--show-token'])).stderr).toContain('--show-token')
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('spawns mr merge when --yes is present', async () => {
    spawnMock.mockReturnValue(scriptedChild({ code: 0 }))
    const result = await service.run(native, undefined, ['mr', 'merge', '1', '--yes'])
    expect(result.code).toBe(0)
    expect(spawnMock.mock.calls[0]?.[1]).toEqual(['mr', 'merge', '1', '--yes'])
  })

  it('kills glab when the process exceeds the timeout', async () => {
    vi.useFakeTimers()
    const child = hangChild()
    spawnMock.mockReturnValue(child)
    const pending = service.run(native, undefined, ['ci', 'trace', '9'], 30_000)
    await vi.advanceTimersByTimeAsync(30_000)
    const result = await pending
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(result.code).toBe(-1)
    expect(result.stderr).toContain('timed out after 30s')
    vi.useRealTimers()
  })

  it('writes glab stdout to the chosen file and deletes it when glab fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'piwright-glab-'))
    const dest = join(dir, 'job-5-artifacts.zip')
    try {
      spawnMock.mockReturnValue(scriptedChild({ stdout: 'PK\x03\x04zip', code: 0 }))
      const ok = await service.runToFile(native, 'web', ['api', 'projects/group%2Fproj/jobs/5/artifacts'], dest)
      expect(ok.code).toBe(0)
      expect(await readFile(dest, 'utf8')).toBe('PK\x03\x04zip')
      const [command, args, opts] = spawnMock.mock.calls[0] as [string, string[], { cwd: string }]
      expect(command).toBe('glab')
      expect(args).toEqual(['api', 'projects/group%2Fproj/jobs/5/artifacts'])
      expect(opts.cwd).toBe('D:\\proj\\web')

      spawnMock.mockReturnValue(scriptedChild({ stderr: 'no artifacts\n', code: 1 }))
      const failed = await service.runToFile(native, undefined, ['api', 'projects/group%2Fproj/jobs/5/artifacts'], dest)
      expect(failed.code).toBe(1)
      expect(failed.stderr).toContain('no artifacts')
      await expect(stat(dest)).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('downloads an ssh artifact from /tmp and removes the remote file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'piwright-glab-'))
    const dest = join(dir, 'job-5-artifacts.zip')
    sshExec.mockImplementation(async (server: { id: string }, command: string) => {
      expect(server.id).toBe('s1')
      if (command.startsWith('mktemp ')) return { code: 0, stdout: '/tmp/piwright-artifact.Ab12\n', stderr: '', timedOut: false }
      if (command.startsWith('rm -f ')) return { code: 0, stdout: '', stderr: '', timedOut: false }
      expect(command).toContain("'glab' 'api' 'projects/group%2Fproj/jobs/5/artifacts'")
      expect(command).toContain('> \'/tmp/piwright-artifact.Ab12\'')
      expect(command).not.toContain('/home/a/proj')
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    })
    sshFastGet.mockImplementation(async (remote: string, local: string, cb: (err?: Error | null) => void) => {
      expect(remote).toBe('/tmp/piwright-artifact.Ab12')
      expect(local).toBe(dest)
      const { writeFile } = await import('node:fs/promises')
      await writeFile(local, 'PK')
      cb(null)
    })
    try {
      const result = await service.runToFile(ssh, 'web', ['api', 'projects/group%2Fproj/jobs/5/artifacts'], dest)
      expect(result.code).toBe(0)
      expect(await readFile(dest, 'utf8')).toBe('PK')
      const commands = sshExec.mock.calls.map((call) => call[1] as string)
      expect(commands[0]).toBe('mktemp /tmp/piwright-artifact.XXXXXX')
      expect(commands.some((command) => command.startsWith('rm -f '))).toBe(true)
      expect(commands.some((command) => command.includes(ssh.dir))).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns a spawn error instead of throwing', async () => {
    const error = Object.assign(new Error('spawn glab ENOENT'), { code: 'ENOENT' })
    spawnMock.mockReturnValue(scriptedChild({ error }))
    const result = await service.run(native, undefined, ['mr', 'list'])
    expect(result.code).toBe(-1)
    expect(result.stderr).toContain('ENOENT')
  })
})
