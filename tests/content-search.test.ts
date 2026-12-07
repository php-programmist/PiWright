import { describe, expect, it } from 'vitest'
import { compileContentQuery, fileMaskMatches, hitsInText } from '../src/main/files/content-search'
import type { ContentSearchQuery } from '../src/shared/ipc-contracts'

const base: ContentSearchQuery = { text: 'cat', matchCase: false, wholeWord: false, regex: false, fileMask: '' }

describe('compileContentQuery', () => {
  it('is case-insensitive unless match case is on', () => {
    const loose = compileContentQuery({ ...base, text: 'Hello' })
    const strict = compileContentQuery({ ...base, text: 'Hello', matchCase: true })
    expect(loose.ok && loose.re.test('hello')).toBe(true)
    expect(strict.ok && strict.re.test('hello')).toBe(false)
    expect(strict.ok && strict.re.test('Hello')).toBe(true)
  })

  it('treats whole words as unicode letter boundaries', () => {
    const compiled = compileContentQuery({ ...base, text: 'слово', wholeWord: true })
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    const found = hitsInText('a.txt', 'это слово и словоформа', compiled.re, 10, () => false)
    expect(found.hits.map((hit) => hit.column)).toEqual([5])
  })

  it('returns an error for a broken regex', () => {
    const compiled = compileContentQuery({ ...base, text: '(', regex: true })
    expect(compiled.ok).toBe(false)
  })
})

describe('fileMaskMatches', () => {
  it('matches basename globs, braces and paths', () => {
    expect(fileMaskMatches('src/a.ts', '')).toBe(true)
    expect(fileMaskMatches('src/a.ts', '*.ts, *.md')).toBe(true)
    expect(fileMaskMatches('src/a.TS', '*.ts')).toBe(true)
    expect(fileMaskMatches('src/a.ts', '*.md')).toBe(false)
    expect(fileMaskMatches('src/a.tsx', '*.{ts,tsx}')).toBe(true)
    expect(fileMaskMatches('src/a.ts', 'src/*.ts')).toBe(true)
    expect(fileMaskMatches('lib/a.ts', 'src/*.ts')).toBe(false)
  })
})

describe('hitsInText', () => {
  it('reports 1-based line and column and keeps the match inside the preview', () => {
    const compiled = compileContentQuery({ ...base, text: 'hello' })
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    const found = hitsInText('sub/a.txt', 'xx hello\nnope', compiled.re, 10, () => false)
    expect(found.stopped).toBe(false)
    expect(found.hits).toEqual([
      {
        path: 'sub/a.txt',
        line: 1,
        column: 4,
        preview: 'xx hello',
        matchStart: 3,
        matchEnd: 8
      }
    ])
  })
})
