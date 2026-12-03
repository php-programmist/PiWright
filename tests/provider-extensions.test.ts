import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { hostProjectFs } from '../src/main/fs/project-fs'
import {
  extensionEnabled,
  findProviderExtensions,
  npmPackageName,
  readPiPackages
} from '../src/main/pi/provider-extensions'

const dirs: string[] = []

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'piwright-provider-ext-'))
  dirs.push(dir)
  return dir
}

function write(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

describe('provider extension discovery', () => {
  it('parses npm package names and settings package entries', () => {
    expect(npmPackageName('npm:pi-xai-oauth')).toBe('pi-xai-oauth')
    expect(npmPackageName('npm:pi-xai-oauth@1.7.4')).toBe('pi-xai-oauth')
    expect(npmPackageName('npm:@scope/pkg@1.0.0')).toBe('@scope/pkg')
    expect(npmPackageName('git:https://example.com/pkg')).toBeNull()
    expect(readPiPackages({ packages: ['npm:a', { source: 'npm:b', extensions: ['-index.ts'] }, 1] })).toEqual([
      { source: 'npm:a' },
      { source: 'npm:b', extensions: ['-index.ts'] }
    ])
    expect(extensionEnabled('extensions/index.ts', ['-index.ts'])).toBe(false)
    expect(extensionEnabled('extensions/xai-oauth.ts', ['-index.ts'])).toBe(true)
    expect(extensionEnabled('extensions/xai-oauth.ts', [])).toBe(false)
  })

  it('returns only entry files that register a provider', async () => {
    const root = tempDir()
    const agent = join(root, 'agent')
    const project = join(root, 'proj')
    write(
      join(agent, 'settings.json'),
      JSON.stringify({
        packages: [
          'npm:pi-xai-oauth',
          { source: 'npm:pi-lsp-extension', extensions: ['-index.ts'] },
          'npm:pi-caveman',
          'npm:@scope/models'
        ]
      })
    )
    write(
      join(agent, 'npm', 'node_modules', 'pi-xai-oauth', 'package.json'),
      JSON.stringify({ pi: { extensions: ['./extensions'] } })
    )
    write(
      join(agent, 'npm', 'node_modules', 'pi-xai-oauth', 'extensions', 'xai-oauth.ts'),
      'import { register } from "./xai/register"\nexport default function (pi) { register(pi) }\n'
    )
    write(
      join(agent, 'npm', 'node_modules', 'pi-xai-oauth', 'extensions', 'xai', 'register.ts'),
      'export function register(pi) { pi.registerProvider("xai-auth", {}) }\n'
    )
    write(
      join(agent, 'npm', 'node_modules', 'pi-lsp-extension', 'package.json'),
      JSON.stringify({ pi: { extensions: ['./index.ts'] } })
    )
    write(join(agent, 'npm', 'node_modules', 'pi-lsp-extension', 'index.ts'), 'pi.registerProvider("lsp", {})\n')
    write(
      join(agent, 'npm', 'node_modules', 'pi-caveman', 'package.json'),
      JSON.stringify({ pi: { extensions: ['./index.ts'] } })
    )
    write(join(agent, 'npm', 'node_modules', 'pi-caveman', 'index.ts'), 'export default function () {}\n')
    write(
      join(agent, 'npm', 'node_modules', '@scope', 'models', 'package.json'),
      JSON.stringify({ name: '@scope/models' })
    )
    write(
      join(agent, 'npm', 'node_modules', '@scope', 'models', 'extensions', 'index.ts'),
      'pi.registerProvider("local", {})\n'
    )
    write(join(agent, 'extensions', 'local-provider.ts'), 'pi.registerProvider("disk", {})\n')
    write(join(agent, 'extensions', 'notes.ts'), 'export const note = "no provider"\n')
    write(join(project, '.pi', 'extensions', 'proj-provider', 'index.ts'), 'pi.registerProvider("proj", {})\n')

    const found = await findProviderExtensions(hostProjectFs, agent, project)
    expect(found).toEqual(
      [
        join(agent, 'extensions', 'local-provider.ts'),
        join(agent, 'npm', 'node_modules', '@scope', 'models', 'extensions', 'index.ts'),
        join(agent, 'npm', 'node_modules', 'pi-xai-oauth', 'extensions', 'xai-oauth.ts'),
        join(project, '.pi', 'extensions', 'proj-provider', 'index.ts')
      ].sort()
    )
  })
})
