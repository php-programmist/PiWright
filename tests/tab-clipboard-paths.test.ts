import { describe, expect, it } from 'vitest'
import { tabClipboardPaths, toHostAbsolute } from '../src/shared/file-paths'

const win = { kind: 'native', dir: 'D:\\Projects\\foo' }
const ssh = { kind: 'ssh', dir: '/home/u/app' }
const wsl = { kind: 'wsl', dir: '\\\\wsl.localhost\\Ubuntu\\home\\u\\foo' }

describe('tabClipboardPaths', () => {
  it('joins a project-relative file path with the host separator', () => {
    expect(tabClipboardPaths(win, 'file', 'src/a.ts', true)).toEqual({
      absolute: 'D:\\Projects\\foo\\src\\a.ts',
      relative: 'src/a.ts'
    })
    expect(tabClipboardPaths(win, 'diff', 'src/a.ts', false)).toEqual({
      absolute: 'D:\\Projects\\foo/src/a.ts',
      relative: 'src/a.ts'
    })
    expect(tabClipboardPaths(win, 'tool-diff', 'src/a.ts', true).relative).toBe('src/a.ts')
    expect(tabClipboardPaths(win, 'deploy-sync', 'src', true)).toEqual({
      absolute: 'D:\\Projects\\foo\\src',
      relative: 'src'
    })
  })

  it('keeps slash separators for an SSH project on Windows', () => {
    expect(tabClipboardPaths(ssh, 'file', 'src/a.ts', true)).toEqual({
      absolute: '/home/u/app/src/a.ts',
      relative: 'src/a.ts'
    })
  })

  it('copies a remote path as-is and adds a relative path only inside the project', () => {
    expect(tabClipboardPaths(win, 'remote-file', '/var/www/a.txt', true)).toEqual({
      absolute: '/var/www/a.txt',
      relative: null
    })
    expect(tabClipboardPaths(ssh, 'remote-diff', '/home/u/app/src/a.ts', true)).toEqual({
      absolute: '/home/u/app/src/a.ts',
      relative: 'src/a.ts'
    })
  })

  it('copies a transcript path and a relative path only when it is inside the project', () => {
    expect(tabClipboardPaths(win, 'transcript', 'D:\\Projects\\foo\\notes\\s.jsonl', true)).toEqual({
      absolute: 'D:\\Projects\\foo\\notes\\s.jsonl',
      relative: 'notes/s.jsonl'
    })
    expect(tabClipboardPaths(win, 'transcript', 'C:\\Users\\u\\.pi\\agent\\sessions\\s.jsonl', true)).toEqual({
      absolute: 'C:\\Users\\u\\.pi\\agent\\sessions\\s.jsonl',
      relative: null
    })
  })

  it('offers nothing when the tab has no path', () => {
    expect(tabClipboardPaths(win, 'file', undefined, true)).toEqual({ absolute: null, relative: null })
    expect(tabClipboardPaths(win, 'file', '', true)).toEqual({ absolute: null, relative: null })
    expect(tabClipboardPaths(win, 'kanban', undefined, true)).toEqual({ absolute: null, relative: null })
  })

  it('builds a WSL UNC absolute path with backslashes', () => {
    expect(toHostAbsolute(wsl.dir, 'src/a.ts', true)).toBe('\\\\wsl.localhost\\Ubuntu\\home\\u\\foo\\src\\a.ts')
    expect(tabClipboardPaths(wsl, 'file', 'src/a.ts', true).absolute).toBe(
      '\\\\wsl.localhost\\Ubuntu\\home\\u\\foo\\src\\a.ts'
    )
  })
})
