/** glab check on the project backend: native spawn, wsl.exe, or ssh. No token or host is injected. */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import type { ProjectEntry, Settings } from '../../shared/ipc-contracts'
import {
  GLAB_AUTH_ARGS,
  GLAB_NO_SSH,
  GLAB_NO_WSL,
  glabErrorResult,
  glabPlatformFromUname,
  glabPlatformOf,
  interpretGlabProbe,
  type GlabCommandResult,
  type GlabPlatform,
  type GlabProbeResult
} from '../../shared/glab-probe'
import { errorMessage } from '../../shared/errors'
import { buildBashCommand, buildWslSpawnArgs } from '../pi/backends/shell'
import { listWslDistros, wslPathFor } from '../pi/backends/wsl'
import { projectKeyOf } from '../settings/project-settings'
import { getSshService } from '../ssh/ssh-service'

const TIMEOUT_MS = 30_000
const UNAME_TIMEOUT_MS = 15_000
const OUTPUT_LIMIT = 256 * 1024

export async function probeGlab(project: ProjectEntry | null, settings: Settings): Promise<GlabProbeResult> {
  try {
    return await interpretGlabProbe(
      () => runGlab(project, settings),
      () => backendOs(project, settings)
    )
  } catch (err) {
    return glabErrorResult(errorMessage(err))
  }
}

async function runGlab(project: ProjectEntry | null, settings: Settings): Promise<GlabCommandResult> {
  const args = [...GLAB_AUTH_ARGS]
  if (project === null || project.kind === 'native') {
    return capture(
      spawn('glab', args, {
        cwd: project === null ? undefined : probeCwd(project, settings),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      }),
      true
    )
  }
  if (project.kind === 'wsl') {
    const distro = settings.wslDistro.trim() || (await listWslDistros())[0]
    if (distro === undefined) throw new Error(GLAB_NO_WSL)
    const cwd = await wslPathFor(distro, probeCwd(project, settings))
    return capture(
      spawn('wsl.exe', buildWslSpawnArgs(distro, cwd, buildBashCommand('glab', args)), {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      }),
      false
    )
  }
  const server = settings.sshServers.find((entry) => entry.id === project.serverId)
  if (server === undefined) throw new Error(GLAB_NO_SSH)
  const result = await getSshService().exec(server, buildBashCommand('glab', args), {
    cwd: probeCwd(project, settings),
    login: true,
    timeoutMs: TIMEOUT_MS
  })
  if (result.timedOut) return { code: -1, stdout: result.stdout, stderr: result.stderr, notFound: false, timedOut: true, failed: null }
  return {
    code: result.code ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
    notFound: false,
    timedOut: false,
    failed: null
  }
}

async function backendOs(project: ProjectEntry | null, settings: Settings): Promise<GlabPlatform | 'unknown'> {
  if (project === null || project.kind === 'native') return glabPlatformOf(process.platform)
  if (project.kind === 'wsl') return 'linux'
  const server = settings.sshServers.find((entry) => entry.id === project.serverId)
  if (server === undefined) return 'unknown'
  const result = await getSshService().exec(server, buildBashCommand('uname', ['-s']), {
    login: true,
    timeoutMs: UNAME_TIMEOUT_MS
  })
  if (result.timedOut || (result.code ?? 1) !== 0) return 'unknown'
  return glabPlatformFromUname(result.stdout)
}

function probeCwd(project: ProjectEntry, settings: Settings): string {
  const rel = settings.projectGitRepos[projectKeyOf(project)]
  if (rel !== undefined && /^[^\\/]{1,128}$/.test(rel) && rel !== '.' && rel !== '..') return join(project.dir, rel)
  return project.dir
}

function capture(child: ChildProcess, notFoundOnEnoent: boolean): Promise<GlabCommandResult> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result: GlabCommandResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish({ code: -1, stdout, stderr, notFound: false, timedOut: true, failed: null })
    }, TIMEOUT_MS)
    timer.unref()
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < OUTPUT_LIMIT) stdout += chunk
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < OUTPUT_LIMIT) stderr += chunk
    })
    child.on('error', (err: NodeJS.ErrnoException) => {
      const notFound = notFoundOnEnoent && err.code === 'ENOENT'
      finish({
        code: -1,
        stdout,
        stderr: err.message,
        notFound,
        timedOut: false,
        failed: notFound ? null : err.message
      })
    })
    child.on('close', (code) => {
      finish({ code: code ?? -1, stdout, stderr, notFound: false, timedOut: false, failed: null })
    })
  })
}
