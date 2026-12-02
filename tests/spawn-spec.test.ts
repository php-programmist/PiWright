import { describe, expect, it } from 'vitest'
import { buildNativeSpec } from '../src/main/pi/backends/native'
import { buildWslSpec, buildWslBashCommand } from '../src/main/pi/backends/wsl'
import { buildSshSpec } from '../src/main/pi/backends/ssh'
import { sessionFileFromArgs } from '../src/main/pi/pi-args'
import { spawnFromSpec } from '../src/main/pi/backends/spawn'
import type { PiSpawnSpec, PiSpawnRequest } from '../src/main/pi/backends/types'
import type { SshServerEntry } from '../src/shared/ipc-contracts'

const REQ: PiSpawnRequest = { cwd: 'C:\\proj', args: ['--mode', 'rpc'] }

describe('spawn specs', () => {
  it('native spec keeps a single PATH key with the pi directory prepended', () => {
    const spec = buildNativeSpec('C:\\tools\\pi.cmd', REQ)
    expect(spec).toMatchObject({ mode: 'native', piPath: 'C:\\tools\\pi.cmd', args: ['--mode', 'rpc'], cwd: 'C:\\proj' })
    const pathKeys = Object.keys(spec.env ?? {}).filter((k) => k.toLowerCase() === 'path')
    expect(pathKeys).toEqual(['PATH'])
    expect(spec.env?.['PATH']?.indexOf('C:\\tools;')).toBe(0)
    const original = process.env['PATH'] ?? process.env['Path'] ?? ''
    if (original.length > 0) expect(spec.env?.['PATH']).toContain(original)
  })

  it('wsl spec converts a UNC cwd without probes and keeps the original cwd', async () => {
    const spec = await buildWslSpec('Ubuntu', '/home/u/.local/bin/pi', {
      cwd: '\\\\wsl.localhost\\Ubuntu\\home\\u\\proj',
      args: ['--mode', 'rpc']
    })
    expect(spec.mode).toBe('wsl')
    expect(spec.wsl).toEqual({ distro: 'Ubuntu', cwd: '/home/u/proj' })
    expect(spec.cwd).toBe('\\\\wsl.localhost\\Ubuntu\\home\\u\\proj')
  })

  it('native spec merges request env over the process environment', () => {
    const spec = buildNativeSpec('C:\\tools\\pi.cmd', { ...REQ, env: { PIWRIGHT_BROWSER_CDP: 'localhost:9223' } })
    expect(spec.env?.['PIWRIGHT_BROWSER_CDP']).toBe('localhost:9223')
    expect(spec.env?.['PATH']).toContain('C:\\tools')
    // Герметично к харнессу: сам тест-раннер может быть запущен из pi-сессии с браузерным env.
    const saved = process.env['PIWRIGHT_BROWSER_CDP']
    delete process.env['PIWRIGHT_BROWSER_CDP']
    try {
      const specNoEnv = buildNativeSpec('C:\\tools\\pi.cmd', REQ)
      expect(specNoEnv.env?.['PIWRIGHT_BROWSER_CDP']).toBeUndefined()
    } finally {
      if (saved !== undefined) process.env['PIWRIGHT_BROWSER_CDP'] = saved
    }
  })

  it('wsl spec carries request env and the command gets export prefixes', async () => {
    const spec = await buildWslSpec('Ubuntu', '/home/u/.local/bin/pi', {
      cwd: '\\\\wsl.localhost\\Ubuntu\\home\\u\\proj',
      args: ['--mode', 'rpc'],
      env: { PIWRIGHT_BROWSER_CDP: "it's:9223", PLAYWRIGHT_MCP_CDP_ENDPOINT: 'http://localhost:9223' }
    })
    expect(spec.env).toEqual({ PIWRIGHT_BROWSER_CDP: "it's:9223", PLAYWRIGHT_MCP_CDP_ENDPOINT: 'http://localhost:9223' })
    const command = buildWslBashCommand(spec)
    expect(command).toContain("export PIWRIGHT_BROWSER_CDP='it'\\''s:9223'; ")
    expect(command).toContain("export PLAYWRIGHT_MCP_CDP_ENDPOINT='http://localhost:9223'; ")
    expect(command.endsWith("'/home/u/.local/bin/pi' '--mode' 'rpc'")).toBe(true)
    const plain = buildWslBashCommand({ env: null, piPath: '/pi', args: [] })
    expect(plain).toBe("'/pi'")
  })

  it('ssh spec carries the server and the secret in memory only', () => {
    const server: SshServerEntry = { id: 'srv1', name: 'box', host: 'example.com', port: 22, user: 'u', auth: 'password' }
    const spec = buildSshSpec(server, { password: 'secret' }, '/usr/local/bin/pi', REQ)
    expect(spec.mode).toBe('ssh')
    expect(spec.ssh).toEqual({ server, secret: { password: 'secret' } })
    expect(JSON.stringify(spec)).not.toContain('settings.json')
  })

  it('extracts the session file from args', () => {
    expect(sessionFileFromArgs(['--mode', 'rpc', '--session', 'C:\\s.json'])).toBe('C:\\s.json')
    expect(sessionFileFromArgs(['--mode', 'rpc'])).toBeNull()
    expect(sessionFileFromArgs(['--mode', 'rpc', '--session'])).toBeNull()
    expect(sessionFileFromArgs(['--mode', 'rpc', '--session', ''])).toBeNull()
  })
})

describe('spawnFromSpec dispatch', () => {
  it('rejects an ssh spec without an ssh service', async () => {
    const spec: PiSpawnSpec = { mode: 'ssh', piPath: 'pi', args: [], cwd: '/x', env: null }
    await expect(spawnFromSpec(spec)).rejects.toThrow()
  })
})
