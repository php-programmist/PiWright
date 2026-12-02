/** Журнал per-origin зума встроенного браузера: `persist:browser-<profile>` → origin → уровень
 *  (уровни Chromium: 0 = 100%). Файл в userData переживает перезапуск; Electron отдаёт только
 *  глобальный zoomLevel сессии, поэтому хранение своё. Формат: { [profile]: { [origin]: level } }. */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { mkdirSync } from 'node:fs'

/** Разумный кап: редиректные цепочки не раздувают файл. */
const MAX_ENTRIES = 500

export class BrowserZoomStore {
  private data: Record<string, Record<string, number>> = {}

  constructor(private readonly filePath: string) {
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [profile, byOrigin] of Object.entries(raw as Record<string, unknown>)) {
          if (byOrigin === null || typeof byOrigin !== 'object' || Array.isArray(byOrigin)) continue
          const levels: Record<string, number> = {}
          for (const [origin, level] of Object.entries(byOrigin as Record<string, unknown>)) {
            if (typeof level === 'number' && Number.isFinite(level)) levels[origin] = level
          }
          this.data[profile] = levels
        }
      }
    } catch {
      this.data = {}
    }
  }

  getZoomLevel(profileId: string, origin: string): number {
    return this.data[profileId]?.[origin] ?? 0
  }

  setZoomLevel(profileId: string, origin: string, level: number): void {
    const byOrigin = this.data[profileId] ?? {}
    byOrigin[origin] = level
    const keys = Object.keys(byOrigin)
    if (keys.length > MAX_ENTRIES) {
      for (const key of keys.slice(0, keys.length - MAX_ENTRIES)) delete byOrigin[key]
    }
    this.data[profileId] = byOrigin
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      writeFileSync(this.filePath, JSON.stringify(this.data), 'utf8')
    } catch {
      // запись неудачна — зум живёт до конца запуска
    }
  }

  /** Удалить записи профиля (удаление профиля). */
  remove(profileId: string): void {
    if (this.data[profileId] === undefined) return
    delete this.data[profileId]
    try {
      writeFileSync(this.filePath, JSON.stringify(this.data), 'utf8')
    } catch {
      // см. setZoomLevel
    }
  }
}
