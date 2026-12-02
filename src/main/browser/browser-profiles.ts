/** Реестр именованных профилей браузера (партиции persist:browser-<id>): JSON в userData
 *  <userData>/browser-profiles.json. Профиль 'default' встроен (не в файле), не удаляется
 *  и не переименовывается. Атомарная запись — tmp + rename (паттерн project-settings). */
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { BrowserProfileInfo } from '../../shared/ipc-contracts'

export const BROWSER_PROFILE_NAME_MAX = 40

export const DEFAULT_BROWSER_PROFILE_ID = 'default'

interface ProfileRecord {
  id: string
  name: string
  createdAt: number
}

interface ProfilesFile {
  version: 1
  profiles: ProfileRecord[]
}

/** Имя профиля: обрезать, схлопнуть пробелы, лимит длины. */
export function sanitizeProfileName(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, BROWSER_PROFILE_NAME_MAX)
}

export class BrowserProfileStore {
  constructor(private readonly filePath: string) {}

  /** Список профилей: 'default' всегда первый, затем пользовательские (в порядке создания). */
  list(): BrowserProfileInfo[] {
    return [
      { id: DEFAULT_BROWSER_PROFILE_ID, name: 'Default' },
      ...this.read().map((profile) => ({ id: profile.id, name: profile.name }))
    ]
  }

  /** Существует ли профиль (default — всегда). */
  exists(id: string): boolean {
    return id === DEFAULT_BROWSER_PROFILE_ID || this.read().some((profile) => profile.id === id)
  }

  /** Создать профиль; пустое имя после санитизации — null. */
  create(rawName: string): BrowserProfileInfo | null {
    const name = sanitizeProfileName(rawName)
    if (name === '') return null
    const profiles = this.read()
    const record: ProfileRecord = { id: randomUUID(), name, createdAt: Date.now() }
    profiles.push(record)
    this.write(profiles)
    return { id: record.id, name: record.name }
  }

  /** Удалить профиль; false — default, неизвестный или файл не изменился. */
  delete(id: string): boolean {
    if (id === DEFAULT_BROWSER_PROFILE_ID) return false
    const profiles = this.read()
    const next = profiles.filter((profile) => profile.id !== id)
    if (next.length === profiles.length) return false
    this.write(next)
    return true
  }

  private read(): ProfileRecord[] {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return []
      const raw = (parsed as ProfilesFile)['profiles']
      if (!Array.isArray(raw)) return []
      return raw.filter(
        (item): item is ProfileRecord =>
          item !== null &&
          typeof item === 'object' &&
          typeof (item as ProfileRecord).id === 'string' &&
          (item as ProfileRecord).id.length > 0 &&
          typeof (item as ProfileRecord).name === 'string'
      )
    } catch {
      return []
    }
  }

  private write(profiles: ProfileRecord[]): void {
    const payload: ProfilesFile = { version: 1, profiles }
    const tmp = `${this.filePath}.tmp`
    writeFileSync(tmp, JSON.stringify(payload, null, 2))
    renameSync(tmp, this.filePath)
  }
}
