import { describe, expect, it } from 'vitest'
import {
  GLAB_AUTH_ARGS,
  GLAB_AUTH_TEXT_ARGS,
  GLAB_LINUX_NOTE,
  GLAB_LOGIN,
  GLAB_MISSING,
  GLAB_READY,
  GLAB_TIMEOUT,
  GLAB_WIN_EXE,
  glabAuthOk,
  glabJsonFormatUnsupported,
  glabMissingLines,
  glabPlatformFromUname,
  interpretGlabProbe,
  type GlabCommandResult
} from '../src/shared/glab-probe'

function ran(patch: Partial<GlabCommandResult> = {}): GlabCommandResult {
  return { code: 0, stdout: '', stderr: '', notFound: false, timedOut: false, failed: null, ...patch }
}

describe('glab probe', () => {
  it('asks glab auth status -F json and never the token', () => {
    expect([...GLAB_AUTH_ARGS]).toEqual(['auth', 'status', '-F', 'json'])
    expect(GLAB_AUTH_ARGS.join(' ')).not.toContain('show-token')
  })

  it('trusts host state over the exit code', () => {
    const ok = JSON.stringify({ hosts: [{ host: 'gitlab.example.com', state: 'success', token: 'glpat-secret' }] })
    expect(glabAuthOk(ok, 1)).toBe(true)
    const bad = JSON.stringify({ hosts: [{ state: 'error', token: 'glpat-secret' }] })
    expect(glabAuthOk(bad, 0)).toBe(false)
    expect(glabAuthOk('', 0)).toBe(true)
    expect(glabAuthOk('not json', 1)).toBe(false)
    expect(glabAuthOk(JSON.stringify({ hosts: [] }), 0)).toBe(false)
    const old = [
      'gitlab.com',
      '  x No token provided',
      'git.example.com',
      '  \u2713 Logged in to git.example.com as akostin (/home/akostin/.config/glab-cli/config.yml)',
      '  ! Invalid token provided'
    ].join('\n')
    expect(glabAuthOk('', 0, old)).toBe(true)
    expect(glabAuthOk('', 0, 'x example.invalid not authenticated with glab')).toBe(false)
    expect(glabJsonFormatUnsupported(ran({ code: 1, stderr: "unknown shorthand flag: 'F' in -F" }))).toBe(true)
    expect(glabJsonFormatUnsupported(ran({ code: 0, stderr: "unknown shorthand flag: 'F' in -F" }))).toBe(false)
  })

  it('install text follows the backend OS and lists every OS when it is unknown', () => {
    const win = glabMissingLines('win32').map((line) => line.text)
    expect(win).toContain(GLAB_MISSING)
    expect(win).toContain('winget install glab.glab')
    expect(win).toContain('choco install glab')
    expect(win).toContain('scoop install glab')
    expect(win).toContain(GLAB_WIN_EXE)
    expect(win).not.toContain('brew install glab')

    const linux = glabMissingLines('linux').map((line) => line.text)
    expect(linux).toContain('brew install glab')
    expect(linux).toContain('pacman -S glab')
    expect(linux).toContain('dnf install glab')
    expect(linux).toContain('apk add glab')
    expect(linux).toContain(GLAB_LINUX_NOTE)
    expect(linux).not.toContain('winget install glab.glab')

    expect(glabMissingLines('darwin').map((line) => line.text)).toEqual([GLAB_MISSING, 'macOS', 'brew install glab'])

    const all = glabMissingLines('unknown').map((line) => line.text)
    expect(all).toContain('winget install glab.glab')
    expect(all).toContain('brew install glab')
    expect(all).toContain('pacman -S glab')
  })

  it('maps uname -s', () => {
    expect(glabPlatformFromUname('Linux\n')).toBe('linux')
    expect(glabPlatformFromUname('Darwin')).toBe('darwin')
    expect(glabPlatformFromUname('MINGW64_NT-10.0')).toBe('win32')
    expect(glabPlatformFromUname('FreeBSD')).toBe('unknown')
    expect(glabPlatformFromUname('')).toBe('unknown')
  })

  it('a missing binary asks for the OS and does not copy command output', async () => {
    let osCalls = 0
    const result = await interpretGlabProbe(
      async () => ran({ code: 127, stderr: 'glab: command not found', stdout: 'glpat-secret' }),
      async () => {
        osCalls += 1
        return 'linux'
      }
    )
    expect(osCalls).toBe(1)
    expect(result.installed).toBe(false)
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).not.toContain('glpat-secret')
    expect(result.lines.some((line) => line.text === 'pacman -S glab')).toBe(true)
  })

  it('ENOENT is a missing binary, project-not-found is a login hint', async () => {
    const missing = await interpretGlabProbe(
      async () => ran({ notFound: true, code: -1 }),
      async () => 'win32'
    )
    expect(missing.installed).toBe(false)
    expect(missing.lines.some((line) => line.text === 'winget install glab.glab')).toBe(true)

    const login = await interpretGlabProbe(
      async () => ran({ code: 1, stderr: 'project not found', stdout: JSON.stringify({ hosts: [{ state: 'error' }] }) }),
      async () => 'linux'
    )
    expect(login.installed).toBe(true)
    expect(login.authenticated).toBe(false)
    expect(login.lines).toEqual([{ kind: 'text', text: GLAB_LOGIN }])
    expect(JSON.stringify(login)).not.toContain('project not found')
  })

  it('glab without -F falls back to status text and still rejects a logged-out host', async () => {
    const calls: string[][] = []
    const loggedIn = await interpretGlabProbe(
      async (args) => {
        calls.push([...args])
        if (args.includes('-F')) return ran({ code: 1, stderr: "unknown shorthand flag: 'F' in -F" })
        return ran({ code: 0, stderr: '\u2713 Logged in to git.example.com as akostin\n  x No token provided' })
      },
      async () => 'linux'
    )
    expect(calls).toEqual([[...GLAB_AUTH_ARGS], [...GLAB_AUTH_TEXT_ARGS]])
    expect(loggedIn.authenticated).toBe(true)
    expect(loggedIn.lines).toEqual([{ kind: 'text', text: GLAB_READY }])

    const loggedOut = await interpretGlabProbe(
      async (args) => {
        if (args.includes('-F')) return ran({ code: 1, stderr: "unknown shorthand flag: 'F' in -F" })
        return ran({ code: 0, stderr: 'x example.invalid not authenticated with glab' })
      },
      async () => 'linux'
    )
    expect(loggedOut.authenticated).toBe(false)
    expect(loggedOut.installed).toBe(true)
    expect(loggedOut.lines).toEqual([{ kind: 'text', text: GLAB_LOGIN }])
  })

  it('a logged-in glab skips the OS lookup and drops the token', async () => {
    let osCalls = 0
    const result = await interpretGlabProbe(
      async () => ran({ stdout: JSON.stringify({ hosts: [{ state: 'success', token: 'glpat-secret' }] }) }),
      async () => {
        osCalls += 1
        return 'linux'
      }
    )
    expect(osCalls).toBe(0)
    expect(result).toEqual({
      ok: true,
      installed: true,
      authenticated: true,
      lines: [{ kind: 'text', text: GLAB_READY }],
      error: null
    })
    expect(JSON.stringify(result)).not.toContain('glpat-secret')
  })

  it('timeout and a dead backend are not install instructions', async () => {
    const timeout = await interpretGlabProbe(
      async () => ran({ timedOut: true }),
      async () => 'linux'
    )
    expect(timeout.installed).toBeNull()
    expect(timeout.error).toBe(GLAB_TIMEOUT)
    expect(timeout.lines.some((line) => line.kind === 'command')).toBe(false)

    const failed = await interpretGlabProbe(
      async () => ran({ failed: 'ssh down' }),
      async () => 'linux'
    )
    expect(failed.error).toBe('ssh down')
    expect(failed.installed).toBeNull()
  })
})
