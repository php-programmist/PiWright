import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { HANDOFF_EXTENSION_VERSION, installHandoffExtension } from '../src/main/pi/handoff-extension'
import { hostProjectFs } from '../src/main/fs/project-fs'

/** Установка расширения handoff: файлы выкладываются, маркер версии решает перезапись. */

let dir: string
const dirs: string[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'piwright-handoff-'))
  dirs.push(dir)
})

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

describe('installHandoffExtension', () => {
  it('writes the extension files and the version marker', async () => {
    expect(await installHandoffExtension({ pfs: hostProjectFs, dir })).toBe(dir)
    const files = readdirSync(dir, { recursive: true }).map((f) => f.toString().replace(/\\/g, '/'))
    expect(files).toContain('index.ts')
    expect(files).toContain('lib/params.ts')
    expect(files).toContain('.version')
    expect(readFileSync(join(dir, '.version'), 'utf8').trim()).toBe(HANDOFF_EXTENSION_VERSION)
    expect(readFileSync(join(dir, 'index.ts'), 'utf8')).toContain('piwright:handoff')
  })

  it('skips writing when the marker matches', async () => {
    await installHandoffExtension({ pfs: hostProjectFs, dir })
    writeFileSync(join(dir, 'index.ts'), 'touched')
    await installHandoffExtension({ pfs: hostProjectFs, dir })
    expect(readFileSync(join(dir, 'index.ts'), 'utf8')).toBe('touched')
  })

  it('reinstalls when the marker differs', async () => {
    writeFileSync(join(dir, '.version'), 'old-version')
    writeFileSync(join(dir, 'index.ts'), 'stale')
    await installHandoffExtension({ pfs: hostProjectFs, dir })
    expect(readFileSync(join(dir, 'index.ts'), 'utf8')).not.toBe('stale')
    expect(readFileSync(join(dir, '.version'), 'utf8').trim()).toBe(HANDOFF_EXTENSION_VERSION)
  })
})
