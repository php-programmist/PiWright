/** glab on the project backend (native, wsl, ssh). Does not inject a token or host and does not scrub the environment.
 *  Probe keeps its own spawn in probe-glab.ts: that check also runs with no project. */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { join, posix } from 'node:path'
import type { ProjectEntry, Settings } from '../../shared/ipc-contracts'
import { GLAB_NO_SSH, GLAB_NO_WSL, glabJsonFormatUnsupported } from '../../shared/glab-probe'
import { legacyGlabApiArgs, legacyGlabPipelineQueries } from '../../shared/glab-json'
import { GLAB_UNEXPECTED_JSON } from '../../shared/gitlab-lists'
import { isValidGitRepoRel } from '../../shared/git-repos'
import { errorMessage } from '../../shared/errors'
import { buildBashCommand, buildWslSpawnArgs, shellQuote } from '../pi/backends/shell'
import { listWslDistros, wslPathFor } from '../pi/backends/wsl'
import { getSshService } from '../ssh/ssh-service'

const GLAB_TIMEOUT_MS = 30_000

export interface GlabRunResult {
  code: number
  stdout: string
  stderr: string
}

export interface GlabJsonResult<T> {
  ok: boolean
  data: T | null
  error: string | null
  code: number
  stdout: string
  stderr: string
}

/** --live/--wait and a TTY prompt would hold the caller until the process timeout. */
function blocked(args: string[]): string | null {
  for (const arg of args) {
    if (arg === '--live' || arg === '--wait' || arg.startsWith('--live=') || arg.startsWith('--wait=')) {
      return 'glab does not run with --live or --wait'
    }
    if (arg === '--show-token' || arg.startsWith('--show-token=')) return 'glab --show-token is not allowed'
  }
  const positional = args.filter((arg) => !arg.startsWith('-'))
  const command = `${positional[0] ?? ''} ${positional[1] ?? ''}`
  if (command === 'auth login') return 'glab auth login waits for a TTY'
  if ((command === 'mr create' || command === 'mr merge') && !args.includes('--yes') && !args.includes('-y')) {
    return `glab ${command} needs --yes`
  }
  if (command === 'mr checkout' && args.some((arg) => arg === '--worktree' || arg.startsWith('--worktree='))) {
    return 'glab mr checkout does not use --worktree'
  }
  return null
}

function withJsonFormat(args: string[]): string[] {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (arg === '-F=json' || arg === '--format=json') return args
    if ((arg === '-F' || arg === '--format') && args[i + 1] === 'json') return args
  }
  return [...args, '-F', 'json']
}

function parsed<T>(result: GlabRunResult): GlabJsonResult<T> {
  if (result.code !== 0) return { ok: false, data: null, error: failureText(result), ...result }
  try {
    const data = JSON.parse(result.stdout) as T
    return { ok: true, data, error: null, ...result }
  } catch {
    const stderr = result.stderr.trim()
    return {
      ok: false,
      data: null,
      error: stderr.length > 0 ? stderr : 'glab returned invalid JSON',
      ...result
    }
  }
}

function failureText(result: GlabRunResult): string {
  const stderr = result.stderr.trim()
  if (stderr.length > 0) return stderr
  const stdout = result.stdout.trim()
  if (stdout.length > 0) return stdout
  return `glab exited with code ${result.code}`
}

function repoCwd(project: ProjectEntry, repo: string | undefined): string | { error: string } {
  if (repo === undefined || repo.length === 0) return project.dir
  if (!isValidGitRepoRel(repo)) return { error: 'Invalid repository.' }
  if (project.kind === 'ssh') return posix.join(project.dir, repo)
  return join(project.dir, repo)
}

function capture(child: ChildProcess, timeoutMs: number): Promise<GlabRunResult> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result: GlabRunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      child.kill()
      const note = `glab timed out after ${Math.round(timeoutMs / 1000)}s`
      const previous = stderr.trim()
      finish({ code: -1, stdout, stderr: previous.length > 0 ? `${previous}\n${note}` : note })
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
      finish({ code: -1, stdout, stderr: err.message })
    })
    child.on('close', (code) => {
      finish({ code: code ?? -1, stdout, stderr })
    })
  })
}

/** Binary stdout (a job artifacts zip) goes to dest. A non-zero exit deletes the partial file. */
function captureFile(child: ChildProcess, dest: string, timeoutMs: number): Promise<GlabRunResult> {
  return new Promise((resolve) => {
    let stderr = ''
    let settled = false
    const file = createWriteStream(dest)
    const timer = setTimeout(() => {
      child.kill()
      const note = `glab timed out after ${Math.round(timeoutMs / 1000)}s`
      const previous = stderr.trim()
      stderr = previous.length > 0 ? `${previous}\n${note}` : note
    }, timeoutMs)
    timer.unref()
    file.on('error', (err: Error) => {
      stderr = stderr.trim().length > 0 ? `${stderr.trim()}\n${err.message}` : err.message
      child.kill()
    })
    child.stdout?.on('data', (chunk: Buffer | string) => {
      file.write(chunk)
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    const finish = (code: number): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const result: GlabRunResult = { code, stdout: '', stderr }
      const settle = (): void => {
        if (code === 0) {
          resolve(result)
          return
        }
        unlink(dest)
          .catch(() => undefined)
          .then(() => resolve(result))
      }
      file.end(() => settle())
    }
    child.on('error', (err: Error) => {
      stderr = stderr.trim().length > 0 ? `${stderr.trim()}\n${err.message}` : err.message
      finish(-1)
    })
    child.on('close', (code) => {
      finish(code ?? -1)
    })
  })
}

export class GitLabService {
  constructor(private readonly getSettings: () => Settings) {}

  async run(
    project: ProjectEntry,
    repo: string | undefined,
    args: string[],
    timeoutMs = GLAB_TIMEOUT_MS
  ): Promise<GlabRunResult> {
    const denied = blocked(args)
    if (denied !== null) return { code: -1, stdout: '', stderr: denied }
    const cwd = repoCwd(project, repo)
    if (typeof cwd !== 'string') return { code: -1, stdout: '', stderr: cwd.error }
    try {
      return await this.exec(project, args, cwd, timeoutMs)
    } catch (err) {
      return { code: -1, stdout: '', stderr: errorMessage(err) }
    }
  }

  async runJson<T>(
    project: ProjectEntry,
    repo: string | undefined,
    args: string[],
    timeoutMs = GLAB_TIMEOUT_MS
  ): Promise<GlabJsonResult<T>> {
    const result = await this.run(project, repo, withJsonFormat(args), timeoutMs)
    if (result.code === 0) return parsed(result)
    if (glabJsonFormatUnsupported(result)) {
      const legacy = await this.legacyJson<T>(project, repo, args, timeoutMs)
      if (legacy !== null) return legacy
    }
    return { ok: false, data: null, error: failureText(result), ...result }
  }

  private async legacyJson<T>(
    project: ProjectEntry,
    repo: string | undefined,
    args: string[],
    timeoutMs: number
  ): Promise<GlabJsonResult<T> | null> {
    const apiArgs = legacyGlabApiArgs(args)
    if (apiArgs !== null) return parsed<T>(await this.run(project, repo, apiArgs, timeoutMs))
    const pair = legacyGlabPipelineQueries(args)
    if (pair === null) return null
    const header = parsed<unknown>(await this.run(project, repo, ['api', pair.pipeline], timeoutMs))
    if (!header.ok || header.data === null || typeof header.data !== 'object' || Array.isArray(header.data)) {
      if (!header.ok) return { ...header, data: null }
      return { ...header, ok: false, data: null, error: GLAB_UNEXPECTED_JSON }
    }
    const jobs = parsed<unknown>(await this.run(project, repo, ['api', pair.jobs], timeoutMs))
    if (!jobs.ok) return { ...jobs, data: null }
    if (!Array.isArray(jobs.data)) return { ...jobs, ok: false, data: null, error: GLAB_UNEXPECTED_JSON }
    return { ...header, data: { ...header.data, jobs: jobs.data } as T }
  }

  /** glab stdout written to dest on the window machine. SSH writes a /tmp file, then sftp, then deletes it. */
  async runToFile(
    project: ProjectEntry,
    repo: string | undefined,
    args: string[],
    dest: string,
    timeoutMs = GLAB_TIMEOUT_MS
  ): Promise<GlabRunResult> {
    const denied = blocked(args)
    if (denied !== null) return { code: -1, stdout: '', stderr: denied }
    const cwd = repoCwd(project, repo)
    if (typeof cwd !== 'string') return { code: -1, stdout: '', stderr: cwd.error }
    try {
      return await this.exec(project, args, cwd, timeoutMs, dest)
    } catch (err) {
      return { code: -1, stdout: '', stderr: errorMessage(err) }
    }
  }

  private async exec(project: ProjectEntry, args: string[], cwd: string, timeoutMs: number, dest?: string): Promise<GlabRunResult> {
    const settings = this.getSettings()
    if (project.kind === 'ssh') {
      const server = settings.sshServers.find((entry) => entry.id === project.serverId)
      if (server === undefined) throw new Error(GLAB_NO_SSH)
      if (dest !== undefined) return this.sshSave(server, args, cwd, dest, timeoutMs)
      const result = await getSshService().exec(server, buildBashCommand('glab', args), {
        cwd,
        login: true,
        timeoutMs
      })
      if (result.timedOut) {
        const note = `glab timed out after ${Math.round(timeoutMs / 1000)}s`
        const previous = result.stderr.trim()
        return { code: -1, stdout: result.stdout, stderr: previous.length > 0 ? `${previous}\n${note}` : note }
      }
      return { code: result.code ?? -1, stdout: result.stdout, stderr: result.stderr }
    }
    if (project.kind === 'wsl') {
      const distro = settings.wslDistro.trim() || (await listWslDistros())[0]
      if (distro === undefined) throw new Error(GLAB_NO_WSL)
      const wslCwd = await wslPathFor(distro, cwd)
      const wslChild = spawn('wsl.exe', buildWslSpawnArgs(distro, wslCwd, buildBashCommand('glab', args)), {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      return dest !== undefined ? captureFile(wslChild, dest, timeoutMs) : capture(wslChild, timeoutMs)
    }
    const child = spawn('glab', args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    return dest !== undefined ? captureFile(child, dest, timeoutMs) : capture(child, timeoutMs)
  }

  /** Zip lands in /tmp on the server, then on dest. The repo cwd is only where glab runs. */
  private async sshSave(
    server: Settings['sshServers'][number],
    args: string[],
    cwd: string,
    dest: string,
    timeoutMs: number
  ): Promise<GlabRunResult> {
    const ssh = getSshService()
    const made = await ssh.exec(server, 'mktemp /tmp/piwright-artifact.XXXXXX', { cwd, login: true, timeoutMs: 15_000 })
    if (made.timedOut) return { code: -1, stdout: '', stderr: 'glab timed out after 15s' }
    const remote = made.stdout.trim()
    if (made.code !== 0 || !/^\/tmp\/piwright-artifact\.[A-Za-z0-9]+$/.test(remote)) {
      const stderr = made.stderr.trim()
      return { code: made.code ?? -1, stdout: '', stderr: stderr.length > 0 ? stderr : 'mktemp failed' }
    }
    const ran = await ssh.exec(server, `${buildBashCommand('glab', args)} > ${shellQuote(remote)}`, {
      cwd,
      login: true,
      timeoutMs
    })
    const remove = async (): Promise<void> => {
      await ssh.exec(server, `rm -f ${shellQuote(remote)}`, { login: true, timeoutMs: 15_000 }).catch(() => undefined)
    }
    if (ran.timedOut || (ran.code ?? -1) !== 0) {
      await remove()
      const note = ran.timedOut ? `glab timed out after ${Math.round(timeoutMs / 1000)}s` : ''
      const stderr = ran.stderr.trim()
      return { code: ran.code ?? -1, stdout: '', stderr: stderr.length > 0 ? stderr : note.length > 0 ? note : `glab exited with code ${ran.code ?? -1}` }
    }
    try {
      const sftp = await ssh.sftp(server)
      await new Promise<void>((resolve, reject) => {
        sftp.fastGet(remote, dest, (err) => (err ? reject(err) : resolve()))
      })
    } catch (err) {
      await remove()
      await unlink(dest).catch(() => undefined)
      return { code: -1, stdout: '', stderr: errorMessage(err) }
    }
    await remove()
    return { code: 0, stdout: '', stderr: ran.stderr }
  }
}
