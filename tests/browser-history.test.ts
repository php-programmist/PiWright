import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BROWSER_HISTORY_LIMIT, BrowserHistoryStore } from '../src/main/browser/browser-history'

function makeStore(): { store: BrowserHistoryStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'piwright-browser-history-'))
  return { store: new BrowserHistoryStore(dir), dir }
}

describe('BrowserHistoryStore', () => {
  it('records visits newest first', () => {
    const { store } = makeStore()
    store.record('default', 'https://a.example', 100)
    store.record('default', 'https://b.example', 200)
    expect(store.search('default', '')).toEqual([
      { url: 'https://b.example', title: '', ts: 200, visits: 1 },
      { url: 'https://a.example', title: '', ts: 100, visits: 1 }
    ])
  })

  it('re-navigating to the same url moves it to the top without duplicating', () => {
    const { store } = makeStore()
    store.record('default', 'https://a.example', 100)
    store.record('default', 'https://b.example', 200)
    store.record('default', 'https://a.example', 300)
    const visits = store.search('default', '')
    expect(visits).toHaveLength(2)
    expect(visits[0]).toEqual({ url: 'https://a.example', title: '', ts: 300, visits: 2 })
  })

  it('caps the journal per profile', () => {
    const { store } = makeStore()
    for (let i = 0; i < BROWSER_HISTORY_LIMIT + 50; i += 1) store.record('default', `https://x.example/${i}`, i)
    const visits = store.search('default', '', BROWSER_HISTORY_LIMIT)
    expect(visits).toHaveLength(BROWSER_HISTORY_LIMIT)
    expect(visits[0]?.url).toBe(`https://x.example/${BROWSER_HISTORY_LIMIT + 49}`)
    expect(visits.at(-1)?.url).toBe(`https://x.example/50`)
  }, 15000)

  it('keeps journals of different profiles separate', () => {
    const { store } = makeStore()
    store.record('default', 'https://a.example', 100)
    store.record('work', 'https://b.example', 200)
    expect(store.search('default', '').map((v) => v.url)).toEqual(['https://a.example'])
    expect(store.search('work', '').map((v) => v.url)).toEqual(['https://b.example'])
  })

  it('backfills the title of the matching visit', () => {
    const { store } = makeStore()
    store.record('default', 'https://a.example', 100)
    store.record('default', 'https://b.example', 200)
    store.setTitle('default', 'https://a.example', 'A page')
    expect(store.search('default', '')).toEqual([
      { url: 'https://b.example', title: '', ts: 200, visits: 1 },
      { url: 'https://a.example', title: 'A page', ts: 100, visits: 1 }
    ])
  })

  it('search matches a substring of url or title case-insensitively', () => {
    const { store } = makeStore()
    store.record('default', 'https://github.com/piwright/repo', 100)
    store.setTitle('default', 'https://github.com/piwright/repo', 'PiWright Repository')
    store.record('default', 'https://example.com/docs', 200)
    expect(store.search('default', 'github').map((v) => v.url)).toEqual(['https://github.com/piwright/repo'])
    expect(store.search('default', 'REPOSITORY').map((v) => v.url)).toEqual(['https://github.com/piwright/repo'])
    expect(store.search('default', 'docs.gif')).toEqual([])
    expect(store.search('default', 'https://example')).toHaveLength(1)
  })

  it('search respects the limit', () => {
    const { store } = makeStore()
    for (let i = 0; i < 30; i += 1) store.record('default', `https://x.example/${i}`, i)
    expect(store.search('default', '', 5)).toHaveLength(5)
    expect(store.search('default', 'x.example', 5)).toHaveLength(5)
    expect(store.search('default', 'x.example', 5)[0]?.url).toBe('https://x.example/29')
  })

  it('persists across instances and sanitizes the profile file name', () => {
    const { store, dir } = makeStore()
    store.record('my profile/1', 'https://a.example', 100)
    const again = new BrowserHistoryStore(dir)
    expect(again.search('my profile/1', '')).toEqual([{ url: 'https://a.example', title: '', ts: 100, visits: 1 }])
    expect(again.search('default', '')).toEqual([])
  })

  it('ignores a corrupt journal file', () => {
    const { store, dir } = makeStore()
    writeFileSync(join(dir, 'default.json'), '{not json')
    expect(store.search('default', '')).toEqual([])
    store.record('default', 'https://a.example', 100)
    expect(JSON.parse(readFileSync(join(dir, 'default.json'), 'utf8'))).toHaveLength(1)
  })

  it('ignores non-string entries and empty urls', () => {
    const { store, dir } = makeStore()
    writeFileSync(join(dir, 'default.json'), JSON.stringify([{ url: 'https://ok.example', title: '', ts: 1 }, null, { title: 'no url' }]))
    expect(store.search('default', '')).toEqual([{ url: 'https://ok.example', title: '', ts: 1 }])
    store.record('default', '')
    expect(store.search('default', '')).toHaveLength(1)
  })

  it('counts repeat visits for suggestion ranking', () => {
    const { store } = makeStore()
    store.record('default', 'https://a.example', 100)
    store.record('default', 'https://a.example', 200)
    store.record('default', 'https://a.example', 300)
    store.record('default', 'https://b.example', 400)
    expect(store.entries('default').map((e) => [e.url, e.visits])).toEqual([
      ['https://b.example', 1],
      ['https://a.example', 3]
    ])
  })

  it('counts a legacy entry without visits as one visit', () => {
    const { store, dir } = makeStore()
    writeFileSync(join(dir, 'default.json'), JSON.stringify([{ url: 'https://old.example', title: '', ts: 1 }]))
    store.record('default', 'https://old.example', 200)
    expect(store.entries('default')[0]).toEqual({ url: 'https://old.example', title: '', ts: 200, visits: 2 })
  })
})
