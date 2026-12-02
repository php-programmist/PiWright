import { describe, expect, it } from 'vitest'
import { rankSuggestions } from '../src/main/browser/suggest'
import type { BrowserHistoryEntry } from '../src/shared/ipc-contracts'

function entry(url: string, opts: Partial<BrowserHistoryEntry> = {}): BrowserHistoryEntry {
  return { url, title: '', ts: 100, ...opts }
}

describe('rankSuggestions', () => {
  it('empty query returns top sites by visits then freshness without highlight', () => {
    const suggestions = rankSuggestions(
      [
        entry('https://old.example', { ts: 100, visits: 5 }),
        entry('https://fresh.example', { ts: 900, visits: 5 }),
        entry('https://top.example', { ts: 100, visits: 9 }),
        entry('https://once.example', { ts: 999 })
      ],
      ''
    )
    expect(suggestions.map((s) => s.url)).toEqual([
      'https://top.example',
      'https://fresh.example',
      'https://old.example',
      'https://once.example'
    ])
    expect(suggestions[0]).toMatchObject({ matchField: null, matchStart: -1, matchLength: 0 })
  })

  it('bare url prefix beats host prefix regardless of visits', () => {
    const suggestions = rankSuggestions(
      [
        entry('https://www.example.com', { visits: 50 }),
        entry('https://example.org', { visits: 1 })
      ],
      'example'
    )
    expect(suggestions.map((s) => s.url)).toEqual(['https://example.org', 'https://www.example.com'])
    expect(suggestions[0]).toMatchObject({ matchField: 'url', matchStart: 8, matchLength: 7 })
    expect(suggestions[1]).toMatchObject({ matchField: 'url', matchStart: 12, matchLength: 7 })
  })

  it('frequency ranks entries within the same tier', () => {
    const suggestions = rankSuggestions(
      [
        entry('https://a.example/one', { visits: 2, ts: 900 }),
        entry('https://a.example/two', { visits: 7, ts: 100 }),
        entry('https://a.example/three', { visits: 7, ts: 500 })
      ],
      'a.example'
    )
    expect(suggestions.map((s) => s.url)).toEqual([
      'https://a.example/three',
      'https://a.example/two',
      'https://a.example/one'
    ])
  })

  it('matches the path as a bare-url prefix', () => {
    const suggestions = rankSuggestions([entry('https://example.com/docs/api'), entry('https://example.com/blog')], 'example.com/d')
    expect(suggestions.map((s) => s.url)).toEqual(['https://example.com/docs/api'])
    expect(suggestions[0]).toMatchObject({ matchField: 'url', matchStart: 8, matchLength: 13 })
  })

  it('matches a substring of the url when no prefix applies', () => {
    const suggestions = rankSuggestions([entry('https://news.example.com')], 's.example')
    expect(suggestions).toHaveLength(1)
    expect(suggestions[0]).toMatchObject({ matchField: 'url', matchStart: 11, matchLength: 9 })
  })

  it('matches the title and highlights it when the url does not match', () => {
    const suggestions = rankSuggestions([entry('https://x.example', { title: 'PiWright Repository' })], 'repository')
    expect(suggestions).toHaveLength(1)
    expect(suggestions[0]).toMatchObject({ matchField: 'title', matchStart: 9, matchLength: 10 })
  })

  it('drops entries without any match', () => {
    const suggestions = rankSuggestions([entry('https://a.example'), entry('https://b.example', { title: 'B' })], 'zzz')
    expect(suggestions).toEqual([])
  })

  it('treats a legacy entry without visits as a single visit', () => {
    const suggestions = rankSuggestions(
      [{ url: 'https://legacy.example', title: '', ts: 100 }, entry('https://new.example', { visits: 2 })],
      'e'
    )
    expect(suggestions.map((s) => s.url)).toEqual(['https://new.example', 'https://legacy.example'])
    expect(suggestions[1]?.visits).toBe(1)
  })

  it('respects the limit', () => {
    const entries = Array.from({ length: 12 }, (_, i) => entry(`https://x.example/${i}`, { visits: i + 1 }))
    expect(rankSuggestions(entries, 'x.example')).toHaveLength(8)
    expect(rankSuggestions(entries, 'x.example', 3)).toHaveLength(3)
    expect(rankSuggestions(entries, 'x.example', 3)[0]?.url).toBe('https://x.example/11')
  })

  it('is case-insensitive and ignores query whitespace', () => {
    const suggestions = rankSuggestions([entry('https://Example.COM/Docs')], '  EXAMPLE.com  ')
    expect(suggestions).toHaveLength(1)
    expect(suggestions[0]).toMatchObject({ matchField: 'url', matchStart: 8, matchLength: 11 })
  })
})
