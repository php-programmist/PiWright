/** Ранжирование подсказок адресной строки (Chrome-style): префиксные совпадения сильнее
 *  подстрочных, внутри уровня — частота визитов, затем свежесть; пустой запрос — топ-сайты.
 *  Чистая функция без electron — тестируется юнитами. План: spec/browser-plan.md, задача 6. */
import type { BrowserHistoryEntry, BrowserSuggestion } from '../../shared/ipc-contracts'

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//

/** Отранжированные подсказки: tier 3 — префикс URL без схемы, 2 — префикс хоста (без www.),
 *  1 — подстрока в url/title; внутри уровня visits↓, затем ts↓. */
export function rankSuggestions(entries: BrowserHistoryEntry[], query: string, limit = 8): BrowserSuggestion[] {
  const q = query.trim().toLowerCase()
  const candidates: Array<{ suggestion: BrowserSuggestion; tier: number }> = []
  for (const entry of entries) {
    const visits = entry.visits ?? 1
    if (q === '') {
      candidates.push({
        suggestion: { url: entry.url, title: entry.title, visits, ts: entry.ts, matchField: null, matchStart: -1, matchLength: 0 },
        tier: 0
      })
      continue
    }
    const urlLower = entry.url.toLowerCase()
    const bareOffset = urlLower.match(SCHEME_RE)?.[0].length ?? 0
    const bare = urlLower.slice(bareOffset)
    const slash = bare.indexOf('/')
    const host = slash === -1 ? bare : bare.slice(0, slash)
    const hostNaked = host.startsWith('www.') ? host.slice(4) : host
    let tier = 0
    let matchField: 'url' | 'title' | null = null
    let matchStart = -1
    let matchLength = 0
    if (bare.startsWith(q)) {
      tier = 3
      matchField = 'url'
      matchStart = bareOffset
      matchLength = q.length
    } else if (hostNaked.startsWith(q)) {
      tier = 2
      matchField = 'url'
      matchStart = urlLower.indexOf(hostNaked)
      matchLength = q.length
    } else if (bare.includes(q)) {
      tier = 1
      matchField = 'url'
      matchStart = urlLower.indexOf(q)
      matchLength = q.length
    } else if (entry.title.toLowerCase().includes(q)) {
      tier = 1
      matchField = 'title'
      matchStart = entry.title.toLowerCase().indexOf(q)
      matchLength = q.length
    } else {
      continue
    }
    candidates.push({ suggestion: { url: entry.url, title: entry.title, visits, ts: entry.ts, matchField, matchStart, matchLength }, tier })
  }
  candidates.sort(
    (a, b) => b.tier - a.tier || b.suggestion.visits - a.suggestion.visits || b.suggestion.ts - a.suggestion.ts
  )
  return candidates.slice(0, limit).map((c) => c.suggestion)
}
