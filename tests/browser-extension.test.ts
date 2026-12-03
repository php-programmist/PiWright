import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { BROWSER_EXTENSION_VERSION, installBrowserExtension } from '../src/main/pi/browser-extension'
import { hostProjectFs } from '../src/main/fs/project-fs'

/** Установка расширения browser: файлы выкладываются, маркер версии решает перезапись. */

let dir: string
const dirs: string[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'piwright-browser-ext-'))
  dirs.push(dir)
})

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

describe('installBrowserExtension', () => {
  it('writes the extension files and the version marker', async () => {
    expect(await installBrowserExtension({ pfs: hostProjectFs, dir })).toBe(dir)
    const files = readdirSync(dir, { recursive: true }).map((f) => f.toString().replace(/\\/g, '/'))
    expect(files).toContain('index.ts')
    expect(files).toContain('lib/cdp.ts')
    expect(files).toContain('lib/tools.ts')
    expect(files).toContain('.version')
    expect(readFileSync(join(dir, '.version'), 'utf8').trim()).toBe(BROWSER_EXTENSION_VERSION)
    expect(readFileSync(join(dir, 'index.ts'), 'utf8')).toContain('browser_navigate')
    expect(readFileSync(join(dir, 'lib/cdp.ts'), 'utf8')).toContain('CdpConnection')
    expect(readFileSync(join(dir, 'lib/tools.ts'), 'utf8')).toContain('browserSnapshot')
  })

  it('skips writing when the marker matches', async () => {
    await installBrowserExtension({ pfs: hostProjectFs, dir })
    writeFileSync(join(dir, 'index.ts'), 'touched')
    await installBrowserExtension({ pfs: hostProjectFs, dir })
    expect(readFileSync(join(dir, 'index.ts'), 'utf8')).toBe('touched')
  })

  it('reinstalls when the marker differs', async () => {
    writeFileSync(join(dir, '.version'), 'old-version')
    writeFileSync(join(dir, 'index.ts'), 'stale')
    await installBrowserExtension({ pfs: hostProjectFs, dir })
    expect(readFileSync(join(dir, 'index.ts'), 'utf8')).not.toBe('stale')
    expect(readFileSync(join(dir, '.version'), 'utf8').trim()).toBe(BROWSER_EXTENSION_VERSION)
  })

  it('recopies tools.ts when the marker is the previous browser version', async () => {
    mkdirSync(join(dir, 'lib'))
    writeFileSync(join(dir, '.version'), 'browser-3\n')
    writeFileSync(join(dir, 'lib/tools.ts'), 'stale tools')
    await installBrowserExtension({ pfs: hostProjectFs, dir })
    const tools = readFileSync(join(dir, 'lib/tools.ts'), 'utf8')
    expect(tools).toContain('belongs to tab')
    expect(tools).not.toBe('stale tools')
    expect(readFileSync(join(dir, '.version'), 'utf8').trim()).toBe(BROWSER_EXTENSION_VERSION)
    expect(BROWSER_EXTENSION_VERSION).not.toBe('browser-3')
  })
})
