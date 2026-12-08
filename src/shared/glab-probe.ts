/** glab probe result. Settings and the dock render `lines`. Tokens never appear there. */

export type GlabPlatform = 'win32' | 'darwin' | 'linux'

export type GlabProbeLine = { kind: 'text'; text: string } | { kind: 'command'; text: string }

export interface GlabProbeResult {
  ok: boolean
  /** false: not on PATH. null: the check stopped before a PATH answer (timeout, backend down). */
  installed: boolean | null
  authenticated: boolean
  lines: GlabProbeLine[]
  error: string | null
}

export interface GlabCommandResult {
  code: number
  stdout: string
  stderr: string
  notFound: boolean
  timedOut: boolean
  failed: string | null
}

export const GLAB_AUTH_ARGS = ['auth', 'status', '-F', 'json'] as const
export const GLAB_AUTH_TEXT_ARGS = ['auth', 'status'] as const

export const GLAB_READY = 'glab is installed and logged in.'
export const GLAB_LOGIN =
  'glab is installed but not logged in. Run glab auth login. The host comes from the git remote. PiWright does not store the token or the host.'
export const GLAB_MISSING = 'glab was not found in PATH. PiWright does not install it.'
export const GLAB_WIN_EXE = 'Or download the exe from the gitlab-org/cli releases.'
export const GLAB_LINUX_NOTE = 'brew install glab is the official method. The other commands are distro packages.'
export const GLAB_TIMEOUT = 'Checking glab timed out.'
export const GLAB_NO_WSL = 'No WSL distro available. Set it in settings.'
export const GLAB_NO_SSH = 'SSH server for this project is missing. Check settings.'
export const GLAB_BAD_PROJECT = 'Invalid project.'
export const GLAB_CHECK_FAILED = 'Could not check glab.'

const OS_LABEL: Record<GlabPlatform, string> = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux'
}

const INSTALL_COMMANDS: Record<GlabPlatform, readonly string[]> = {
  win32: ['winget install glab.glab', 'choco install glab', 'scoop install glab'],
  darwin: ['brew install glab'],
  linux: ['brew install glab', 'pacman -S glab', 'dnf install glab', 'apk add glab']
}

const ALL_PLATFORMS: GlabPlatform[] = ['win32', 'darwin', 'linux']

export function glabPlatformOf(platform: string): GlabPlatform | 'unknown' {
  if (platform === 'win32' || platform === 'darwin' || platform === 'linux') return platform
  return 'unknown'
}

export function glabPlatformFromUname(stdout: string): GlabPlatform | 'unknown' {
  const name = stdout.trim().split('\n').pop()?.trim() ?? ''
  if (name === 'Linux') return 'linux'
  if (name === 'Darwin') return 'darwin'
  if (/^(MINGW|MSYS|CYGWIN|Windows)/i.test(name)) return 'win32'
  return 'unknown'
}

export function glabMissingLines(os: GlabPlatform | 'unknown'): GlabProbeLine[] {
  const lines: GlabProbeLine[] = [{ kind: 'text', text: GLAB_MISSING }]
  const platforms = os === 'unknown' ? ALL_PLATFORMS : [os]
  for (const platform of platforms) {
    lines.push({ kind: 'text', text: OS_LABEL[platform] })
    for (const command of INSTALL_COMMANDS[platform]) lines.push({ kind: 'command', text: command })
    if (platform === 'win32') lines.push({ kind: 'text', text: GLAB_WIN_EXE })
    if (platform === 'linux') lines.push({ kind: 'text', text: GLAB_LINUX_NOTE })
  }
  return lines
}

/** glab before `-F` prints usage and exits 1. Status text is a second run, on stderr. */
export function glabJsonFormatUnsupported(result: Pick<GlabCommandResult, 'code' | 'stdout' | 'stderr'>): boolean {
  if (result.code === 0) return false
  if (glabAuthHosts(result.stdout) !== null) return false
  return /unknown shorthand flag: 'F'|flag provided but not defined: -F/.test(`${result.stderr}\n${result.stdout}`)
}

/** `glab auth status` can exit 0 while a host is in state "error", and old glab exits 0 when no host is logged in. Trust JSON hosts when present, else the status text. */
export function glabAuthOk(stdout: string, code: number, stderr = ''): boolean {
  const hosts = glabAuthHosts(stdout)
  if (hosts !== null) return hosts.some((host) => host.state === 'success')
  const text = `${stdout}\n${stderr}`
  if (text.includes('Logged in to ')) return true
  if (/not authenticated|No token provided|Invalid token provided/.test(text)) return false
  return code === 0
}

function glabAuthHosts(stdout: string): { state: string }[] | null {
  const trimmed = stdout.trim()
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let value: unknown
  try {
    value = JSON.parse(trimmed.slice(start, end + 1))
  } catch {
    return null
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const hosts = (value as { hosts?: unknown }).hosts
  if (!Array.isArray(hosts)) return null
  const out: { state: string }[] = []
  for (const host of hosts) {
    if (host === null || typeof host !== 'object' || Array.isArray(host)) continue
    const state = (host as { state?: unknown }).state
    if (typeof state === 'string') out.push({ state })
  }
  return out
}

export function glabReadyResult(): GlabProbeResult {
  return { ok: true, installed: true, authenticated: true, lines: [{ kind: 'text', text: GLAB_READY }], error: null }
}

export function glabLoginResult(): GlabProbeResult {
  return { ok: false, installed: true, authenticated: false, lines: [{ kind: 'text', text: GLAB_LOGIN }], error: null }
}

export function glabMissingResult(os: GlabPlatform | 'unknown'): GlabProbeResult {
  return { ok: false, installed: false, authenticated: false, lines: glabMissingLines(os), error: null }
}

export function glabErrorResult(error: string): GlabProbeResult {
  return { ok: false, installed: null, authenticated: false, lines: [{ kind: 'text', text: error }], error }
}

export async function interpretGlabProbe(
  run: (args: readonly string[]) => Promise<GlabCommandResult>,
  os: () => Promise<GlabPlatform | 'unknown'>
): Promise<GlabProbeResult> {
  let result = await run(GLAB_AUTH_ARGS)
  if (glabJsonFormatUnsupported(result)) result = await run(GLAB_AUTH_TEXT_ARGS)
  if (result.timedOut) return glabErrorResult(GLAB_TIMEOUT)
  if (result.failed !== null) return glabErrorResult(result.failed)
  if (result.notFound || result.code === 127) return glabMissingResult(await os())
  if (glabAuthOk(result.stdout, result.code, result.stderr)) return glabReadyResult()
  return glabLoginResult()
}
