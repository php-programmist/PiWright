/** Журнал визитов встроенного браузера: per-profile JSON в userData
 *  (<baseDir>/<profileId>.json), запись при did-navigate, кап записей, поиск по подстроке
 *  (url+title). Хранилище синхронное и best-effort: сбой диска не должен ломать навигацию.
 *  Атомарная запись — tmp + rename (паттерн project-settings). */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserHistoryEntry } from '../../shared/ipc-contracts'

/** Кап журнала одного профиля (новейшие первыми). */
export const BROWSER_HISTORY_LIMIT = 1000

/** Дефолтный лимит выдачи поиска. */
export const BROWSER_HISTORY_SEARCH_LIMIT = 50

export class BrowserHistoryStore {
  constructor(private readonly baseDir: string) {}

  /** Записать визит. Повторный визит на тот же URL (reload, возврат) поднимает существующую
   *  запись наверх с новым временем и наращивает счётчик визитов (title сохраняется
   *  до дозаписи со страницы). */
  record(profileId: string, url: string, ts = Date.now()): void {
    if (url === '') return
    const entries = this.read(profileId)
    const existing = entries.findIndex((e) => e.url === url)
    const title = existing !== -1 ? entries[existing].title : ''
    const visits = existing !== -1 ? (entries[existing].visits ?? 1) + 1 : 1
    if (existing !== -1) entries.splice(existing, 1)
    entries.unshift({ url, title, ts, visits })
    this.write(profileId, entries.slice(0, BROWSER_HISTORY_LIMIT))
  }

  /** Все записи профиля (новейшие первыми) — пул для ранжирования подсказок адресной строки. */
  entries(profileId: string): BrowserHistoryEntry[] {
    return this.read(profileId)
  }

  /** Дозаписать title в последнюю запись с этим URL (title приходит позже did-navigate). */
  setTitle(profileId: string, url: string, title: string): void {
    if (url === '' || title === '') return
    const entries = this.read(profileId)
    const entry = entries.find((e) => e.url === url)
    if (entry === undefined || entry.title === title) return
    entry.title = title
    this.write(profileId, entries)
  }

  /** Поиск по подстроке (url+title, без учёта регистра), новейшие первыми;
   *  пустой запрос — последние визиты. */
  search(profileId: string, query: string, limit = BROWSER_HISTORY_SEARCH_LIMIT): BrowserHistoryEntry[] {
    const entries = this.read(profileId)
    const q = query.trim().toLowerCase()
    if (q === '') return entries.slice(0, limit).map((e) => ({ ...e }))
    const hits: BrowserHistoryEntry[] = []
    for (const entry of entries) {
      if (entry.url.toLowerCase().includes(q) || entry.title.toLowerCase().includes(q)) {
        hits.push({ ...entry })
        if (hits.length >= limit) break
      }
    }
    return hits
  }

  /** Удалить журнал профиля (удаление профиля). */
  remove(profileId: string): void {
    try {
      rmSync(this.path(profileId), { force: true })
    } catch {
      // History is best-effort.
    }
  }

  private path(profileId: string): string {
    const safe = profileId.replace(/[^a-zA-Z0-9_-]/g, '_')
    return join(this.baseDir, `${safe}.json`)
  }

  private read(profileId: string): BrowserHistoryEntry[] {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path(profileId), 'utf8'))
      if (!Array.isArray(parsed)) return []
      return parsed.filter(
        (e): e is BrowserHistoryEntry =>
          e !== null && typeof e === 'object' && typeof (e as BrowserHistoryEntry).url === 'string'
      )
    } catch {
      return []
    }
  }

  private write(profileId: string, entries: BrowserHistoryEntry[]): void {
    try {
      mkdirSync(this.baseDir, { recursive: true })
      const file = this.path(profileId)
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(entries, null, 2))
      renameSync(tmp, file)
    } catch {
      // History is best-effort.
    }
  }
}
